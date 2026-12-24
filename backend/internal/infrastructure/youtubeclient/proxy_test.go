package youtubeclient

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	youtubeapp "evd/internal/application/youtube"
)

func TestProxyRejectsUnconfirmedOrInvalidPorts(t *testing.T) {
	t.Parallel()
	for _, body := range []string{
		`{}`,
		`{"port":123,"ports":[123]}`,
		`{"port":40000,"ports":[40001]}`,
		`{"port":40000,"ports":[40000,0]}`,
		`{"port":40000,"ports":[40000,65536]}`,
		`{"port":40000,"ports":[40000]}{}`,
	} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			_, _ = io.WriteString(w, body)
		}))
		_, err := NewClient(server.URL).CheckProxy(context.Background(), 40000)
		server.Close()
		if !errors.Is(err, youtubeapp.ErrUnavailable) {
			t.Errorf("response %q: expected unavailable, got %v", body, err)
		}
	}
}

func TestProxyPortBoundsCancellationAndRedirects(t *testing.T) {
	t.Parallel()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/proxy" {
			t.Error("unexpected redirect or invalid request forwarded")
		}
		if r.Method == "GET" {
			http.Redirect(w, r, "/other", http.StatusTemporaryRedirect)
			return
		}
		_, _ = io.WriteString(w, `{"port":65535,"ports":[1,65535]}`)
	}))
	defer server.Close()
	client := NewClient(server.URL)
	ctx := context.Background()
	for _, port := range []int{-1, 0, 65536} {
		if _, err := client.CheckProxy(ctx, port); !errors.Is(err, youtubeapp.ErrInvalidPort) {
			t.Errorf("port %d: expected invalid port, got %v", port, err)
		}
	}
	if _, err := client.SetProxy(ctx, 65535); err != nil {
		t.Fatal(err)
	}
	if _, err := client.GetProxy(ctx); !errors.Is(err, youtubeapp.ErrUnavailable) {
		t.Errorf("redirect: expected unavailable, got %v", err)
	}
	ctx, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := client.CheckProxy(ctx, 1); !errors.Is(err, youtubeapp.ErrUnavailable) {
		t.Errorf("cancelled: expected unavailable, got %v", err)
	}
}
