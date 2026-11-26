// Command games-server runs the multiplayer rooms for the portfolio games.
//
// In production nginx serves the static site and proxies /games/ws here.
// Locally, pass -static to also serve the site from disk:
//
//	go run . -addr :8080 -static ..
package main

import (
	"context"
	"encoding/json"
	"flag"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/coder/websocket"
)

func main() {
	addr := flag.String("addr", "127.0.0.1:8090", "listen address")
	static := flag.String("static", "", "serve this directory as the site (local dev only)")
	origins := flag.String("origins", "chetanbhosale.com,www.chetanbhosale.com,localhost:*,127.0.0.1:*", "allowed websocket origins")
	flag.Parse()

	hub := newHub()
	go hub.sweep()

	mux := http.NewServeMux()
	mux.HandleFunc("/games/ws", func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, &websocket.AcceptOptions{OriginPatterns: strings.Split(*origins, ",")})
		if err != nil {
			return
		}
		c.SetReadLimit(maxMessageBytes)
		hub.serve(r.Context(), c)
	})
	mux.HandleFunc("/games/health", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(hub.stats())
	})
	if *static != "" {
		files := http.FileServer(http.Dir(*static))
		mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-cache")
			files.ServeHTTP(w, r)
		})
		log.Printf("serving %s as the site", *static)
	}

	srv := &http.Server{Addr: *addr, Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	go func() {
		log.Printf("listening on http://%s", *addr)
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatal(err)
		}
	}()

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	<-stop
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	srv.Shutdown(ctx)
}
