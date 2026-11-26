package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"math/big"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/coder/websocket"
)

const (
	maxMessageBytes = 1024
	maxRooms        = 200
	maxPlayers      = 10
	defaultSize     = 4
	defaultWords    = 50
	countdownLead   = 3500 * time.Millisecond
	tickEvery       = 100 * time.Millisecond
	maxCharsPerSec  = 25 // 300 WPM, faster is treated as cheating
	charSlack       = 8
	maxMsgsPerSec   = 40
	roomIdleTimeout = 30 * time.Minute
	codeAlphabet    = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
	codeLength      = 5
	carCount        = 4
)

// wordChoices are the race lengths players can pick.
var wordChoices = map[int]bool{25: true, 50: true, 100: true, 150: true, 200: true}

// raceLimit gives slow typists room to finish: 30s plus about 25 WPM worth of time.
func raceLimit(words int) time.Duration {
	return 30*time.Second + time.Duration(words)*2400*time.Millisecond
}

type client struct {
	id   string
	name string
	car  int
	send chan []byte
	room *room

	windowStart time.Time
	windowMsgs  int
}

type player struct {
	c          *client
	lane       int
	progress   int
	errs       int
	crashed    bool
	finished   bool
	finishedAt time.Duration
	place      int
}

type room struct {
	mu         sync.Mutex
	code       string
	hostID     string
	players    []*player
	state      string // lobby, countdown, racing, results
	size       int
	words      int
	text       string
	startAt    time.Time
	round      int
	lastActive time.Time
	results    []resultRow
}

type resultRow struct {
	ID       string  `json:"id"`
	Name     string  `json:"name"`
	Car      int     `json:"car"`
	Place    int     `json:"place"`
	Finished bool    `json:"finished"`
	TimeMs   int64   `json:"timeMs"`
	WPM      float64 `json:"wpm"`
	Acc      float64 `json:"acc"`
	Errs     int     `json:"errs"`
	Progress float64 `json:"progress"`
}

type inMsg struct {
	T       string `json:"t"`
	Size    int    `json:"size"`
	Words   int    `json:"words"`
	Name    string `json:"name"`
	Car     int    `json:"car"`
	Code    string `json:"code"`
	I       int    `json:"i"`
	Errs    int    `json:"errs"`
	Crashed bool   `json:"crashed"`
}

type hub struct {
	mu    sync.Mutex
	rooms map[string]*room
}

func newHub() *hub { return &hub{rooms: map[string]*room{}} }

func (h *hub) stats() map[string]int {
	h.mu.Lock()
	defer h.mu.Unlock()
	players := 0
	for _, r := range h.rooms {
		r.mu.Lock()
		players += len(r.players)
		r.mu.Unlock()
	}
	return map[string]int{"rooms": len(h.rooms), "players": players}
}

func (h *hub) sweep() {
	for range time.Tick(time.Minute) {
		h.mu.Lock()
		for code, r := range h.rooms {
			r.mu.Lock()
			if len(r.players) == 0 || time.Since(r.lastActive) > roomIdleTimeout {
				delete(h.rooms, code)
			}
			r.mu.Unlock()
		}
		h.mu.Unlock()
	}
}

func (h *hub) serve(ctx context.Context, conn *websocket.Conn) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	c := &client{id: randomString("abcdefghijklmnopqrstuvwxyz0123456789", 8), name: "Racer", send: make(chan []byte, 64)}

	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case b := <-c.send:
				wctx, wcancel := context.WithTimeout(ctx, 5*time.Second)
				err := conn.Write(wctx, websocket.MessageText, b)
				wcancel()
				if err != nil {
					cancel()
					return
				}
			}
		}
	}()

	defer func() {
		h.leave(c)
		conn.CloseNow()
	}()

	c.push(map[string]any{"t": "hello", "you": c.id})
	for {
		_, data, err := conn.Read(ctx)
		if err != nil {
			return
		}
		if !c.allow() {
			conn.Close(websocket.StatusPolicyViolation, "too many messages")
			return
		}
		var m inMsg
		if json.Unmarshal(data, &m) != nil {
			continue
		}
		h.handle(c, m)
	}
}

func (c *client) allow() bool {
	now := time.Now()
	if now.Sub(c.windowStart) > time.Second {
		c.windowStart, c.windowMsgs = now, 0
	}
	c.windowMsgs++
	return c.windowMsgs <= maxMsgsPerSec
}

// push drops the message if the client is too slow to keep up.
func (c *client) push(v any) {
	b, err := json.Marshal(v)
	if err != nil {
		return
	}
	select {
	case c.send <- b:
	default:
	}
}

func (c *client) errorMsg(msg string) { c.push(map[string]any{"t": "error", "msg": msg}) }

func (h *hub) handle(c *client, m inMsg) {
	switch m.T {
	case "ping":
		c.push(map[string]any{"t": "pong", "now": time.Now().UnixMilli()})
	case "create":
		h.leave(c)
		c.name, c.car = cleanName(m.Name), clampCar(m.Car)
		if strings.TrimSpace(m.Name) == "" {
			c.errorMsg("Enter your name first.")
			return
		}
		r := h.createRoom(c.id)
		if r == nil {
			c.errorMsg("Too many rooms right now. Try again in a minute.")
			return
		}
		r.mu.Lock()
		r.size, r.words = clampSize(m.Size, 2), clampWords(m.Words)
		r.addLocked(c)
		r.mu.Unlock()
	case "join":
		h.leave(c)
		c.name, c.car = cleanName(m.Name), clampCar(m.Car)
		if strings.TrimSpace(m.Name) == "" {
			c.errorMsg("Enter your name first.")
			return
		}
		h.mu.Lock()
		r := h.rooms[strings.ToUpper(strings.TrimSpace(m.Code))]
		h.mu.Unlock()
		if r == nil {
			c.errorMsg("Room not found. Check the code.")
			return
		}
		r.mu.Lock()
		defer r.mu.Unlock()
		switch {
		case len(r.players) >= r.size:
			c.errorMsg(fmt.Sprintf("Room is full (%d racers max).", r.size))
		case r.state == "countdown" || r.state == "racing":
			c.errorMsg("A race is running in this room. Try again when it ends.")
		default:
			r.addLocked(c)
		}
	default:
		r := c.room
		if r == nil {
			return
		}
		r.mu.Lock()
		defer r.mu.Unlock()
		r.lastActive = time.Now()
		p := r.playerLocked(c.id)
		if p == nil {
			return
		}
		switch m.T {
		case "car":
			if r.state == "lobby" || r.state == "results" {
				c.car = clampCar(m.Car)
				r.broadcastRoomLocked()
			}
		case "settings":
			if c.id == r.hostID && (r.state == "lobby" || r.state == "results") {
				r.size = clampSize(m.Size, len(r.players))
				r.words = clampWords(m.Words)
				r.broadcastRoomLocked()
			}
		case "start":
			if c.id == r.hostID && (r.state == "lobby" || r.state == "results") {
				r.startLocked()
			}
		case "progress":
			r.progressLocked(p, m.I, m.Errs, m.Crashed)
		case "finish":
			r.progressLocked(p, m.I, m.Errs, false)
			if !p.finished && p.progress == len(r.text) && r.state == "racing" {
				p.finished = true
				p.finishedAt = time.Since(r.startAt)
				p.place = r.finishedCountLocked()
				r.broadcastLocked(map[string]any{"t": "finished", "id": c.id, "place": p.place, "timeMs": p.finishedAt.Milliseconds()})
				if r.finishedCountLocked() == len(r.players) {
					r.endLocked()
				}
			}
		}
	}
}

func (h *hub) createRoom(hostID string) *room {
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.rooms) >= maxRooms {
		return nil
	}
	code := randomString(codeAlphabet, codeLength)
	for h.rooms[code] != nil {
		code = randomString(codeAlphabet, codeLength)
	}
	r := &room{code: code, hostID: hostID, state: "lobby", size: defaultSize, words: defaultWords, lastActive: time.Now()}
	h.rooms[code] = r
	return r
}

func (h *hub) leave(c *client) {
	r := c.room
	if r == nil {
		return
	}
	c.room = nil
	r.mu.Lock()
	for i, p := range r.players {
		if p.c == c {
			r.players = append(r.players[:i], r.players[i+1:]...)
			break
		}
	}
	empty := len(r.players) == 0
	if !empty {
		if r.hostID == c.id {
			r.hostID = r.players[0].c.id
		}
		if r.state == "racing" && r.finishedCountLocked() == len(r.players) {
			r.endLocked()
		}
		r.broadcastRoomLocked()
	}
	r.mu.Unlock()
	if empty {
		h.mu.Lock()
		delete(h.rooms, r.code)
		h.mu.Unlock()
	}
}

func (r *room) addLocked(c *client) {
	used := map[int]bool{}
	for _, p := range r.players {
		used[p.lane] = true
	}
	lane := 0
	for used[lane] {
		lane++
	}
	r.players = append(r.players, &player{c: c, lane: lane})
	c.room = r
	r.lastActive = time.Now()
	r.broadcastRoomLocked()
}

func (r *room) playerLocked(id string) *player {
	for _, p := range r.players {
		if p.c.id == id {
			return p
		}
	}
	return nil
}

func (r *room) finishedCountLocked() int {
	n := 0
	for _, p := range r.players {
		if p.finished {
			n++
		}
	}
	return n
}

func (r *room) broadcastLocked(v any) {
	for _, p := range r.players {
		p.c.push(v)
	}
}

func (r *room) broadcastRoomLocked() {
	type pv struct {
		ID   string `json:"id"`
		Name string `json:"name"`
		Car  int    `json:"car"`
		Lane int    `json:"lane"`
	}
	list := make([]pv, 0, len(r.players))
	for _, p := range r.players {
		list = append(list, pv{p.c.id, p.c.name, p.c.car, p.lane})
	}
	for _, p := range r.players {
		p.c.push(map[string]any{"t": "room", "code": r.code, "you": p.c.id, "host": r.hostID, "state": r.state, "size": r.size, "words": r.words, "players": list})
	}
}

func (r *room) startLocked() {
	r.round++
	r.state = "countdown"
	r.text = randomText(r.words)
	r.startAt = time.Now().Add(countdownLead)
	r.results = nil
	for _, p := range r.players {
		p.progress, p.errs, p.crashed, p.finished, p.finishedAt, p.place = 0, 0, false, false, 0, 0
	}
	r.broadcastRoomLocked()
	r.broadcastLocked(map[string]any{"t": "countdown", "text": r.text, "startAt": r.startAt.UnixMilli(), "now": time.Now().UnixMilli()})
	go r.run(r.round, r.startAt)
}

// run drives one race: wait for the start, send ticks, end on timeout.
func (r *room) run(round int, startAt time.Time) {
	time.Sleep(time.Until(startAt))
	r.mu.Lock()
	if r.round != round || r.state != "countdown" {
		r.mu.Unlock()
		return
	}
	r.state = "racing"
	r.broadcastRoomLocked()
	r.mu.Unlock()

	t := time.NewTicker(tickEvery)
	defer t.Stop()
	for range t.C {
		r.mu.Lock()
		if r.round != round || r.state != "racing" {
			r.mu.Unlock()
			return
		}
		if len(r.players) == 0 {
			r.state = "lobby"
			r.mu.Unlock()
			return
		}
		if time.Since(r.startAt) > raceLimit(r.words) {
			r.endLocked()
			r.mu.Unlock()
			return
		}
		ps := make([][3]any, 0, len(r.players))
		for _, p := range r.players {
			crashed := 0
			if p.crashed {
				crashed = 1
			}
			ps = append(ps, [3]any{p.c.id, p.progress, crashed})
		}
		r.broadcastLocked(map[string]any{"t": "tick", "p": ps})
		r.mu.Unlock()
	}
}

func (r *room) progressLocked(p *player, i, errs int, crashed bool) {
	if r.state != "racing" || p.finished {
		return
	}
	limit := int(time.Since(r.startAt).Seconds()*maxCharsPerSec) + charSlack
	if i > limit {
		i = limit
	}
	if i > len(r.text) {
		i = len(r.text)
	}
	if i > p.progress {
		p.progress = i
	}
	if errs > p.errs {
		p.errs = errs
	}
	p.crashed = crashed
}

func (r *room) endLocked() {
	r.state = "results"
	elapsed := time.Since(r.startAt)
	rows := make([]resultRow, 0, len(r.players))
	for _, p := range r.players {
		dur := elapsed
		if p.finished {
			dur = p.finishedAt
		}
		mins := dur.Minutes()
		wpm := 0.0
		if mins > 0 {
			wpm = float64(p.progress) / 5 / mins
		}
		acc := 100.0
		if p.progress+p.errs > 0 {
			acc = float64(p.progress) / float64(p.progress+p.errs) * 100
		}
		rows = append(rows, resultRow{
			ID: p.c.id, Name: p.c.name, Car: p.c.car, Finished: p.finished, TimeMs: dur.Milliseconds(),
			WPM: round1(wpm), Acc: round1(acc), Errs: p.errs, Progress: round1(float64(p.progress) / float64(len(r.text)) * 100),
		})
	}
	sort.SliceStable(rows, func(a, b int) bool {
		if rows[a].Finished != rows[b].Finished {
			return rows[a].Finished
		}
		if rows[a].Finished {
			return rows[a].TimeMs < rows[b].TimeMs
		}
		return rows[a].Progress > rows[b].Progress
	})
	for i := range rows {
		rows[i].Place = i + 1
	}
	r.results = rows
	r.broadcastRoomLocked()
	r.broadcastLocked(map[string]any{"t": "results", "rows": rows})
}

func cleanName(s string) string {
	var b strings.Builder
	n := 0
	for _, ch := range strings.TrimSpace(s) {
		if n >= 16 {
			break
		}
		if unicode.IsPrint(ch) {
			b.WriteRune(ch)
			n++
		}
	}
	if b.Len() == 0 {
		return "Racer"
	}
	return b.String()
}

// clampSize keeps the room size between min (at least 2) and maxPlayers, defaulting when unset.
func clampSize(n, min int) int {
	if min < 2 {
		min = 2
	}
	if n == 0 {
		n = defaultSize
	}
	if n < min {
		n = min
	}
	if n > maxPlayers {
		n = maxPlayers
	}
	return n
}

func clampWords(n int) int {
	if wordChoices[n] {
		return n
	}
	return defaultWords
}

func clampCar(n int) int {
	if n < 0 || n >= carCount {
		return 0
	}
	return n
}

func round1(f float64) float64 { return float64(int(f*10+0.5)) / 10 }

func randomString(alphabet string, n int) string {
	b := make([]byte, n)
	for i := range b {
		k, _ := rand.Int(rand.Reader, big.NewInt(int64(len(alphabet))))
		b[i] = alphabet[k.Int64()]
	}
	return string(b)
}

func randomText(words int) string {
	out := make([]string, words)
	for i := range out {
		k, _ := rand.Int(rand.Reader, big.NewInt(int64(len(wordList))))
		out[i] = wordList[k.Int64()]
	}
	return strings.Join(out, " ")
}
