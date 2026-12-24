package ytdlp

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"
)

func TestReadyChecksProxyAndTokenProvider(t *testing.T) {
	t.Parallel()
	proxy, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = proxy.Close() })
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/ping" {
			http.NotFound(w, r)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(provider.Close)
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	downloader, err := NewDownloader(binary, "socks5h://"+proxy.Addr().String(), provider.URL)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := downloader.Ready(ctx); err != nil {
		t.Fatalf("Ready() error = %v", err)
	}
}

func TestReadyRejectsUnhealthyTokenProvider(t *testing.T) {
	t.Parallel()
	proxy, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = proxy.Close() })
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "unavailable", http.StatusServiceUnavailable)
	}))
	t.Cleanup(provider.Close)
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	downloader, err := NewDownloader(binary, "socks5h://"+proxy.Addr().String(), provider.URL)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := downloader.Ready(ctx); err == nil {
		t.Fatal("Ready() accepted an unhealthy PO-token provider")
	}
}

func TestNewDownloaderRejectsInvalidNetworkConfiguration(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name     string
		proxy    string
		provider string
	}{
		{name: "missing proxy", provider: "http://127.0.0.1:4416"},
		{name: "remote DNS not enforced", proxy: "socks5://127.0.0.1:40000", provider: "http://127.0.0.1:4416"},
		{name: "missing provider", proxy: "socks5h://127.0.0.1:40000"},
		{name: "TLS provider", proxy: "socks5h://127.0.0.1:40000", provider: "https://provider:4416"},
		{name: "provider path", proxy: "socks5h://127.0.0.1:40000", provider: "http://provider:4416/get_pot"},
	}
	for _, test := range tests {
		test := test
		t.Run(test.name, func(t *testing.T) {
			t.Parallel()
			if _, err := NewDownloader("yt-dlp", test.proxy, test.provider); err == nil {
				t.Fatal("NewDownloader accepted invalid network configuration")
			}
		})
	}
}
