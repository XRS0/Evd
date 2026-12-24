package main

import (
	"evd/internal/infrastructure/youtubeclient"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestYouTubeOptions(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Cookie") != "" || r.URL.Path != "/options" {
			t.Error("unexpected upstream request")
		}
		w.Write([]byte(`{"title":"ok","port":1081,"qualities":[{"height":720,"url":"secret"}],"raw":"secret"}`))
	}))
	defer upstream.Close()
	h := youtubeImport(youtubeclient.NewClient(upstream.URL), true)
	for _, tc := range []struct {
		origin, body string
		status       int
	}{
		{"https://other.test", `{}`, 403}, {"https://evd.test", `{"args":"--command"}`, 400}, {"https://evd.test", `{"url":"https://youtu.be/abc12345678","port":1081}`, 200},
	} {
		r := httptest.NewRequest("POST", "https://evd.test/api/youtube-downloads/options", strings.NewReader(tc.body))
		r.Header.Set("Origin", tc.origin)
		r.Header.Set("Cookie", "evd_session=test")
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != tc.status || strings.Contains(w.Body.String(), "secret") {
			t.Errorf("status %d: %s", w.Code, w.Body.String())
		}
	}
}
