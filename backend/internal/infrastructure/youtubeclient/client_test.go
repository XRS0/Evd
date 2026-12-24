package youtubeclient

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	youtubeapp "evd/internal/application/youtube"
)

func TestClientPreservesServiceErrorKinds(t *testing.T) {
	t.Parallel()
	for _, test := range []struct {
		name   string
		status int
		want   error
	}{
		{name: "invalid URL", status: http.StatusBadRequest, want: youtubeapp.ErrInvalidURL},
		{name: "missing job", status: http.StatusNotFound, want: youtubeapp.ErrNotFound},
		{name: "capacity", status: http.StatusTooManyRequests, want: youtubeapp.ErrBusy},
		{name: "VPN unavailable", status: http.StatusServiceUnavailable, want: youtubeapp.ErrUnavailable},
	} {
		test := test
		t.Run(test.name, func(t *testing.T) {
			t.Parallel()
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				http.Error(w, "service detail", test.status)
			}))
			defer server.Close()

			_, err := NewClient(server.URL).Start("https://youtu.be/abc123")
			if !errors.Is(err, test.want) {
				t.Fatalf("Start() error = %v, want kind %v", err, test.want)
			}
		})
	}
}
