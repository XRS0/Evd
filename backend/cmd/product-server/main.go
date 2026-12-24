// The product API extends the live core without taking ownership of its
// in-memory authentication sessions, rooms, or default conversion jobs.
package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"evd/internal/application/catalog"
	"evd/internal/application/personal"
	"evd/internal/application/torrent"
	"evd/internal/config"
	"evd/internal/infrastructure/corebridge"
	"evd/internal/infrastructure/ffmpeg"
	"evd/internal/infrastructure/filesystem"
	"evd/internal/infrastructure/transmission"
	"evd/internal/infrastructure/youtubeclient"
	"evd/internal/transport/cataloghttp"
	httptransport "evd/internal/transport/http"
	"evd/internal/transport/personalhttp"
)

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}

// Leave the default core proxy in charge unless this process can reach Transmission.
func registerTorrentSelection(mux *http.ServeMux, bridge *corebridge.Bridge, cfg config.Config, store *filesystem.Store) {
	if cfg.TransmissionURL == "" {
		return
	}
	client := transmission.NewClient(cfg.TransmissionURL, cfg.TransmissionUser, cfg.TransmissionPass, cfg.TransmissionDownloadDir, store)
	mux.Handle("/api/torrent/select-files", bridge.RequireAuth(httptransport.TorrentFilesHandler(torrent.NewService(client))))
}

func run() error {
	cfg := config.Load()
	coreURL := strings.TrimSpace(os.Getenv("CORE_BACKEND_URL"))
	if coreURL == "" {
		coreURL = "http://127.0.0.1:8080"
	}
	productDir := strings.TrimSpace(os.Getenv("PRODUCT_DIR"))
	if productDir == "" {
		productDir = "./product"
	}
	addr := strings.TrimSpace(os.Getenv("PRODUCT_ADDR"))
	if addr == "" {
		addr = ":8082"
	}
	bridge, err := corebridge.New(coreURL, filepath.Join(productDir, "room-policies.json"))
	if err != nil {
		return fmt.Errorf("product core bridge: %w", err)
	}
	store := filesystem.NewStore(cfg.VideosDir, cfg.HLSDir, cfg.MP4Dir, cfg.TransmissionDownloadDir)
	media, err := catalog.NewService(store, ffmpeg.CatalogAdapter{}, productDir, log.Default())
	if err != nil {
		return fmt.Errorf("product media: %w", err)
	}
	defer media.Close()
	personalLibrary, err := personal.NewService(filepath.Join(productDir, "personal"))
	if err != nil {
		return fmt.Errorf("product personal library: %w", err)
	}

	mux := http.NewServeMux()
	yt := youtubeclient.NewClient(cfg.YouTubeServiceURL)
	mux.Handle("/api/youtube-downloads", bridge.RequireAuth(youtubeImport(yt, false)))
	mux.Handle("/api/youtube-downloads/options", bridge.RequireAuth(youtubeImport(yt, true)))
	mux.Handle("/api/media/", bridge.RequireAuth(cataloghttp.NewHandler(media)))
	mux.Handle("/api/personal", bridge.RequireAuth(personalhttp.NewHandler(personalLibrary, corebridge.UserID)))
	registerTorrentSelection(mux, bridge, cfg, store)
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
		defer cancel()
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(coreURL, "/")+"/api/auth/me", nil)
		if err != nil {
			http.Error(w, "Core unavailable", http.StatusServiceUnavailable)
			return
		}
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			http.Error(w, "Core unavailable", http.StatusServiceUnavailable)
			return
		}
		_, _ = io.CopyN(io.Discard, response.Body, 4096)
		_ = response.Body.Close()
		// The deliberately unauthenticated health request must be rejected by a
		// reachable core, not turned into a new session or cached authorization.
		if response.StatusCode != http.StatusUnauthorized {
			http.Error(w, "Core authentication unavailable", http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		_, _ = io.WriteString(w, "ok\n")
	})
	mux.Handle("/", bridge.Handler())
	server := &http.Server{Addr: addr, Handler: mux, ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 90 * time.Second}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	errorsCh := make(chan error, 1)
	go func() {
		log.Printf("Product API started on %s; existing core remains authoritative", addr)
		errorsCh <- server.ListenAndServe()
	}()
	select {
	case err := <-errorsCh:
		if !errors.Is(err, http.ErrServerClosed) {
			return err
		}
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if err := server.Shutdown(shutdownCtx); err != nil {
			return fmt.Errorf("product shutdown: %w", err)
		}
	}
	return nil
}
