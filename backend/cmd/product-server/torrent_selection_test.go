package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"evd/internal/config"
	"evd/internal/infrastructure/corebridge"
)

func TestProductSelectionChecksCoreSessionOrFallsThroughToCore(t *testing.T) {
	const route = "/api/torrent/select-files"
	const body = `{"torrentId":4,"fileIndexes":[0,1]}`
	core := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer active" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch r.URL.Path {
		case "/api/auth/me":
			_, _ = io.WriteString(w, `{"user":{"id":"guest"}}`)
		case route, "/api/torrent/select":
			w.WriteHeader(http.StatusAccepted)
		default:
			t.Errorf("unexpected core path %s", r.URL.Path)
		}
	}))
	defer core.Close()
	bridge, err := corebridge.New(core.URL, filepath.Join(t.TempDir(), "policies.json"))
	if err != nil {
		t.Fatal(err)
	}
	var calls atomic.Int32
	rpc := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if user, pass, ok := r.BasicAuth(); !ok || user != "rpc-user" || pass != "rpc-pass" || r.Header.Get("Cookie") != "" {
			t.Error("expected only configured Transmission credentials")
		}
		var request struct{ Method string }
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Error(err)
		}
		if request.Method == "torrent-get" {
			_, _ = io.WriteString(w, `{"result":"success","arguments":{"torrents":[{"files":[{"name":"a.mp4"},{"name":"b.mkv"}]}]}}`)
			return
		}
		_, _ = io.WriteString(w, `{"result":"success","arguments":{}}`)
	}))
	defer rpc.Close()
	for _, url := range []string{"", rpc.URL} {
		mux := http.NewServeMux()
		cfg := config.Config{TransmissionURL: url, TransmissionUser: "rpc-user", TransmissionPass: "rpc-pass"}
		registerTorrentSelection(mux, bridge, cfg, nil)
		mux.Handle("/", bridge.Handler())
		check := func(path, token string, want int) {
			t.Helper()
			req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
			req.Header.Set("Authorization", "Bearer "+token)
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)
			if rec.Code != want {
				t.Fatalf("POST %s = %d, want %d: %s", path, rec.Code, want, rec.Body)
			}
		}
		check(route, "expired", http.StatusUnauthorized)
		check("/api/torrent/select", "active", http.StatusAccepted)
		if url == "" {
			check(route, "active", http.StatusAccepted)
		}
		if calls.Load() != 0 {
			t.Fatal("unauthorized or proxied request reached Transmission")
		}
		if url != "" {
			check(route, "active", http.StatusOK)
			if calls.Load() != 3 {
				t.Fatalf("got %d RPCs, want lookup, selection and start", calls.Load())
			}
		}
	}
}
