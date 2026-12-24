package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"evd-youtube-downloader/internal/httpapi"
	"evd-youtube-downloader/internal/jobs"
	"evd-youtube-downloader/internal/ytdlp"
)

func main() {
	serverAddress := env("SERVER_ADDR", ":8081")
	videosDir := env("VIDEOS_DIR", "/videos")
	binary := env("YTDLP_PATH", "yt-dlp")
	proxyURL := strings.TrimSpace(os.Getenv("YOUTUBE_PROXY_URL"))
	potProviderURL := env("YOUTUBE_POT_PROVIDER_URL", "http://127.0.0.1:4416")

	downloader, err := ytdlp.NewDownloader(binary, proxyURL, potProviderURL)
	if err != nil {
		log.Fatalf("invalid downloader configuration: %v", err)
	}
	proxy, err := ytdlp.NewProxySelector(downloader, os.Getenv("YOUTUBE_PROXY_PORTS"), os.Getenv("YOUTUBE_PROXY_STATE_FILE"))
	if err != nil {
		log.Fatalf("invalid proxy configuration: %v", err)
	}
	service := jobs.NewService(proxy.ForPort, videosDir, log.Default())

	server := &http.Server{
		Addr:              serverAddress,
		Handler:           httpapi.New(service, proxy),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      55 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	shutdownContext, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	go func() {
		<-shutdownContext.Done()
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := server.Shutdown(ctx); err != nil {
			log.Printf("YouTube service shutdown failed: %v", err)
		}
	}()

	log.Printf("YouTube download service started on %s", serverAddress)
	if err := server.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
}

func env(key, fallback string) string {
	value := strings.TrimSpace(os.Getenv(key))
	if value == "" {
		return fallback
	}
	return value
}
