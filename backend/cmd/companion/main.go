// Companion runs independently of the in-memory rooms and the playback worker.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"mime"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"evd/internal/application/verifiedimport"
	"evd/internal/config"
	"evd/internal/infrastructure/corebridge"
	"evd/internal/infrastructure/ffmpeg"
	"evd/internal/infrastructure/transmission"
	"evd/internal/transport/devicehttp"
	httptransport "evd/internal/transport/http"
)

const endpoint = "/api/settings/verified-import"

func main() {
	cfg := config.Load()
	core := os.Getenv("CORE_BACKEND_URL")
	if core == "" {
		core = "http://127.0.0.1:8080"
	}
	addr := os.Getenv("COMPANION_ADDR")
	if addr == "" {
		addr = ":8083"
	}
	state := os.Getenv("COMPANION_DIR")
	if state == "" {
		state = "./state"
	}
	owner := strings.TrimSpace(os.Getenv("EVD_IMPORT_OWNER_ID"))
	client := transmission.NewClient(cfg.TransmissionURL, cfg.TransmissionUser, cfg.TransmissionPass, cfg.TransmissionDownloadDir, nil)
	jobs, err := verifiedimport.New(cfg.VideosDir, state, client, ffmpeg.RemuxVerified)
	if err != nil {
		log.Fatal(err)
	}
	bridge, err := corebridge.New(core, filepath.Join(state, "policies.json"))
	if err != nil {
		log.Fatal(err)
	}
	mux := http.NewServeMux()
	settings := importSettings(jobs, owner)
	mux.Handle(endpoint, settings)
	mux.Handle(endpoint+"/series", settings)
	mux.Handle("/api/devices/", devicehttp.New(cfg.VideosDir))
	handler := http.NewServeMux()
	handler.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("ok")) })
	handler.Handle("/api/", bridge.RequireAuth(browserRequests(mux)))
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	srv := &http.Server{Addr: addr, Handler: handler, ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 60 * time.Second}
	done := make(chan struct{})
	go func() {
		defer close(done)
		if owner != "" {
			jobs.Run(ctx)
		}
	}()
	go func() { <-ctx.Done(); srv.Close() }()
	if err = srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
	<-done
}

func browserRequests(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.Method == http.MethodPost {
			if !httptransport.SameOriginRequest(r) {
				http.Error(w, "Forbidden", 403)
				return
			}
			typ, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
			if err != nil || len(r.Header.Values("Content-Type")) != 1 || typ != "application/json" {
				http.Error(w, "Expected JSON", 415)
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func importSettings(s *verifiedimport.Service, owner string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, ok := corebridge.UserID(r.Context())
		if !ok {
			http.Error(w, "Unauthorized", 401)
			return
		}
		edit := owner != "" && user == owner
		switch {
		case r.URL.Path == endpoint+"/series" && r.Method == http.MethodGet:
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(map[string]any{"series": s.Series()})
			return
		case r.URL.Path == endpoint && r.Method == http.MethodPost:
			if !edit {
				http.Error(w, "Forbidden", 403)
				return
			}
			dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024))
			token := func(v any) bool { t, e := dec.Token(); return e == nil && t == v }
			var enabled *bool
			if !token(json.Delim('{')) || !token("enabled") || dec.Decode(&enabled) != nil || enabled == nil || !token(json.Delim('}')) || dec.Decode(new(any)) != io.EOF {
				http.Error(w, "Expected enabled flag", 400)
				return
			}
			if err := s.SetEnabled(*enabled); err != nil {
				log.Printf("import settings: %v", err)
				http.Error(w, "Cannot save settings", 500)
				return
			}
		case r.URL.Path == endpoint && r.Method == http.MethodGet:
		default:
			http.Error(w, "Method not allowed", 405)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(struct {
			verifiedimport.Status
			CanEdit bool `json:"canEdit"`
		}{s.Status(), edit})
	})
}
