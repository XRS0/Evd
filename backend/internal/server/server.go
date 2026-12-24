// Package server assembles the shared EVD core for both command entry points.
package server

import (
	"context"
	"fmt"
	"log"
	"mime"
	"net/http"
	"time"

	"evd/internal/application/auth"
	"evd/internal/application/media"
	"evd/internal/application/torrent"
	"evd/internal/application/watchparty"
	"evd/internal/config"
	"evd/internal/infrastructure/ffmpeg"
	"evd/internal/infrastructure/filesystem"
	"evd/internal/infrastructure/transmission"
	"evd/internal/infrastructure/youtubeclient"
	httptransport "evd/internal/transport/http"
	"github.com/rs/cors"
)

// Run starts the HTTP API and releases background workers when the listener exits.
func Run() error {
	cfg := config.Load()

	_ = mime.AddExtensionType(".m3u8", "application/vnd.apple.mpegurl")
	_ = mime.AddExtensionType(".ts", "video/mp2t")

	store := filesystem.NewStore(cfg.VideosDir, cfg.HLSDir, cfg.MP4Dir, cfg.TransmissionDownloadDir)
	if err := store.EnsureDirs(); err != nil {
		return fmt.Errorf("storage init failed: %w", err)
	}

	transmissionClient := transmission.NewClient(cfg.TransmissionURL, cfg.TransmissionUser, cfg.TransmissionPass, cfg.TransmissionDownloadDir, store)
	torrentService := torrent.NewService(transmissionClient)

	converter := ffmpeg.NewConverter("v5", "v4", cfg.HlsSegmentSeconds)
	mediaService := media.NewService(store, converter, transmissionClient, log.Default())

	youtubeService := youtubeclient.NewClient(cfg.YouTubeServiceURL)

	authService, err := auth.NewService(cfg.UsersFile, time.Duration(cfg.SessionTTLHours)*time.Hour)
	if err != nil {
		return fmt.Errorf("auth init failed: %w", err)
	}
	watchPartyService := watchparty.NewService()

	handler := httptransport.NewHandler(mediaService, torrentService, youtubeService, store, authService, watchPartyService)
	router := httptransport.NewRouter(handler, cfg.HLSDir)

	c := cors.New(cors.Options{
		AllowedOrigins: []string{"*"},
		AllowedMethods: []string{"GET", "POST", "OPTIONS"},
	})

	if cfg.MP4Prewarm {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		mediaService.StartMP4Prewarm(ctx, 45*time.Second)
	}
	httpServer := &http.Server{
		Addr: cfg.ServerAddr, Handler: c.Handler(router),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       90 * time.Second,
	}
	log.Printf("Starting EVD on %s", cfg.ServerAddr)
	return httpServer.ListenAndServe()
}
