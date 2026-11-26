package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

type testClient struct {
	t    *testing.T
	conn *websocket.Conn
	ctx  context.Context
}

func dial(t *testing.T, url string) *testClient {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	t.Cleanup(cancel)
	c, _, err := websocket.Dial(ctx, url, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.CloseNow() })
	return &testClient{t, c, ctx}
}

func (c *testClient) send(v map[string]any) {
	b, _ := json.Marshal(v)
	if err := c.conn.Write(c.ctx, websocket.MessageText, b); err != nil {
		c.t.Fatal(err)
	}
}

// waitFor reads messages until one of type typ arrives.
func (c *testClient) waitFor(typ string) map[string]any {
	c.t.Helper()
	for {
		_, b, err := c.conn.Read(c.ctx)
		if err != nil {
			c.t.Fatalf("waiting for %s: %v", typ, err)
		}
		var m map[string]any
		json.Unmarshal(b, &m)
		if m["t"] == typ {
			return m
		}
	}
}

func newTestServer(t *testing.T) string {
	h := newHub()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		h.serve(r.Context(), c)
	}))
	t.Cleanup(srv.Close)
	return "ws" + strings.TrimPrefix(srv.URL, "http")
}

func TestRaceFlow(t *testing.T) {
	url := newTestServer(t)
	a, b := dial(t, url), dial(t, url)

	a.send(map[string]any{"t": "create", "name": "  Alice\x00  ", "car": 9, "size": 3, "words": 25})
	room := a.waitFor("room")
	code := room["code"].(string)
	if len(code) != codeLength {
		t.Fatalf("code %q", code)
	}
	b.send(map[string]any{"t": "join", "code": strings.ToLower(code), "name": "Bob", "car": 2})
	room = b.waitFor("room")
	players := room["players"].([]any)
	if len(players) != 2 {
		t.Fatalf("want 2 players, got %d", len(players))
	}
	first := players[0].(map[string]any)
	if first["name"] != "Alice" || first["car"].(float64) != 0 {
		t.Fatalf("name and car not cleaned: %v", first)
	}

	// Only the host can start.
	b.send(map[string]any{"t": "start"})
	a.send(map[string]any{"t": "start"})
	cd := a.waitFor("countdown")
	text := cd["text"].(string)
	if cdB := b.waitFor("countdown"); cdB["text"] != text {
		t.Fatal("players got different texts")
	}
	if n := len(strings.Fields(text)); n != 25 {
		t.Fatalf("want 25 words, got %d", n)
	}

	// A full-length finish right at the start is faster than humanly possible and is ignored.
	time.Sleep(time.Until(time.UnixMilli(int64(cd["startAt"].(float64)))) + 50*time.Millisecond)
	a.send(map[string]any{"t": "finish", "i": len(text), "errs": 0})

	// Wait long enough that the whole text is a legal speed, then both finish, Bob first.
	time.Sleep(time.Duration(float64(len(text))/maxCharsPerSec*float64(time.Second)) + 200*time.Millisecond)
	b.send(map[string]any{"t": "finish", "i": len(text), "errs": 3})
	time.Sleep(100 * time.Millisecond)
	a.send(map[string]any{"t": "finish", "i": len(text), "errs": 0})

	res := a.waitFor("results")
	rows := res["rows"].([]any)
	if len(rows) != 2 {
		t.Fatalf("want 2 rows, got %d", len(rows))
	}
	r0, r1 := rows[0].(map[string]any), rows[1].(map[string]any)
	if r0["name"] != "Bob" || r0["place"].(float64) != 1 || r1["name"] != "Alice" {
		t.Fatalf("wrong order: %v / %v", r0, r1)
	}
	if r0["errs"].(float64) != 3 || r0["acc"].(float64) >= 100 {
		t.Fatalf("errors not counted: %v", r0)
	}
}

func TestJoinErrors(t *testing.T) {
	url := newTestServer(t)
	c := dial(t, url)
	c.send(map[string]any{"t": "join", "code": "ZZZZZ", "name": "x"})
	if m := c.waitFor("error"); !strings.Contains(m["msg"].(string), "not found") {
		t.Fatalf("got %v", m)
	}

	host := dial(t, url)
	host.send(map[string]any{"t": "create", "name": "h", "size": 3})
	room := host.waitFor("room")
	code := room["code"].(string)
	if room["size"].(float64) != 3 || room["words"].(float64) != defaultWords {
		t.Fatalf("settings not applied: %v", room)
	}
	for i := 0; i < 2; i++ {
		p := dial(t, url)
		p.send(map[string]any{"t": "join", "code": code, "name": "p"})
		p.waitFor("room")
	}
	extra := dial(t, url)
	extra.send(map[string]any{"t": "join", "code": code, "name": "late"})
	if m := extra.waitFor("error"); !strings.Contains(m["msg"].(string), "full") {
		t.Fatalf("got %v", m)
	}

	nameless := dial(t, url)
	nameless.send(map[string]any{"t": "join", "code": code, "name": "   "})
	if m := nameless.waitFor("error"); !strings.Contains(m["msg"].(string), "name") {
		t.Fatalf("got %v", m)
	}
}

func TestSettingsClamp(t *testing.T) {
	cases := []struct{ in, min, want int }{{0, 2, defaultSize}, {1, 2, 2}, {50, 2, maxPlayers}, {3, 5, 5}, {10, 2, 10}, {20, 2, 20}, {21, 2, 20}}
	for _, c := range cases {
		if got := clampSize(c.in, c.min); got != c.want {
			t.Errorf("clampSize(%d, %d) = %d, want %d", c.in, c.min, got, c.want)
		}
	}
	for in, want := range map[int]int{25: 25, 200: 200, 0: defaultWords, 75: defaultWords, 1000: defaultWords} {
		if got := clampWords(in); got != want {
			t.Errorf("clampWords(%d) = %d, want %d", in, got, want)
		}
	}
	if raceLimit(200) <= raceLimit(25) || raceLimit(25) < 60*time.Second {
		t.Error("race limit should grow with words and allow at least a minute")
	}
}

func TestProgressClamp(t *testing.T) {
	r := &room{state: "racing", text: strings.Repeat("a", 100), startAt: time.Now()}
	p := &player{c: &client{}}
	r.progressLocked(p, 100, 0, false)
	if p.progress > charSlack {
		t.Fatalf("progress %d should be capped near %d at t=0", p.progress, charSlack)
	}
	r.progressLocked(p, 2, 0, false)
	if p.progress < 2 || p.progress > charSlack {
		t.Fatalf("progress must never go backwards: %d", p.progress)
	}
}

func TestTwentyRacerRoom(t *testing.T) {
	url := newTestServer(t)
	host := dial(t, url)
	host.send(map[string]any{"t": "create", "name": "h", "size": maxPlayers})
	room := host.waitFor("room")
	code := room["code"].(string)
	for i := 1; i < maxPlayers; i++ {
		p := dial(t, url)
		p.send(map[string]any{"t": "join", "code": code, "name": fmt.Sprintf("p%d", i)})
		if m := p.waitFor("room"); len(m["players"].([]any)) != i+1 {
			t.Fatalf("player %d saw %d players", i, len(m["players"].([]any)))
		}
	}
	extra := dial(t, url)
	extra.send(map[string]any{"t": "join", "code": code, "name": "late"})
	if m := extra.waitFor("error"); !strings.Contains(m["msg"].(string), "20 racers max") {
		t.Fatalf("got %v", m)
	}
}
