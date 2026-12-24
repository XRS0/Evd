package cataloghttp

import (
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"evd/internal/application/catalog"
	"evd/internal/infrastructure/ffmpeg"
)

type missingStore struct{}

func (missingStore) ResolveVideoPath(string) (string, string, error) { return "", "", os.ErrNotExist }
func (missingStore) MP4Paths(string) (string, string, string)        { return "", "", "" }

func TestCatalogueRejectsMalformedRequests(t *testing.T) {
	service, err := catalog.NewService(missingStore{}, ffmpeg.CatalogAdapter{}, t.TempDir(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer service.Close()
	handler := NewHandler(service)
	for _, tc := range []struct {
		method, path, body string
		status             int
	}{
		{http.MethodPost, "/api/media/details", "", http.StatusMethodNotAllowed},
		{http.MethodPost, "/api/media/prepare", `{"path":"x","audioIndex":1.5}`, http.StatusBadRequest},
		{http.MethodPost, "/api/media/prepare", `{"path":"x","unknown":true}`, http.StatusBadRequest},
		{http.MethodPost, "/api/media/prepare", `{"path":"x"} {"path":"y"}`, http.StatusBadRequest},
		{http.MethodGet, "/api/media/subtitles?path=x&stream=-1", "", http.StatusBadRequest},
		{http.MethodGet, "/api/media/subtitles?path=x&stream=not-an-index", "", http.StatusBadRequest},
		{http.MethodGet, "/api/media/renditions/../../outside", "", http.StatusNotFound},
		{http.MethodGet, "/api/media/details?path=missing.mkv", "", http.StatusNotFound},
		{http.MethodGet, "/api/media/unknown", "", http.StatusNotFound},
	} {
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body)))
		if response.Code != tc.status {
			t.Errorf("%s %s: HTTP %d, want %d: %s", tc.method, tc.path, response.Code, tc.status, response.Body.String())
		}
		if !strings.Contains(response.Header().Get("Content-Type"), "application/json") {
			t.Errorf("error response is not JSON: %s", response.Body.String())
		}
	}
}

func TestRenditionContentSupportsRangeAndHead(t *testing.T) {
	path := filepath.Join(t.TempDir(), "test.mp4")
	data := []byte("0123456789seekable-mp4")
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodGet, "/api/media/renditions/test", nil)
	request.Header.Set("Range", "bytes=4-9")
	response := httptest.NewRecorder()
	serveMedia(response, request, path, "video/mp4")
	if response.Code != http.StatusPartialContent || !bytes.Equal(response.Body.Bytes(), data[4:10]) || response.Header().Get("Accept-Ranges") != "bytes" {
		t.Fatalf("range response: %d %s %s", response.Code, response.Header(), response.Body.Bytes())
	}
	response = httptest.NewRecorder()
	serveMedia(response, httptest.NewRequest(http.MethodHead, "/api/media/renditions/test", nil), path, "video/mp4")
	body, _ := io.ReadAll(response.Result().Body)
	if response.Code != http.StatusOK || len(body) != 0 || response.Header().Get("Content-Length") != "22" {
		t.Fatalf("HEAD response: %d %s %q", response.Code, response.Header(), body)
	}
}

func TestCapacityErrorsUseInsufficientStorage(t *testing.T) {
	response := httptest.NewRecorder()
	writeError(response, catalog.ErrCapacity)
	if response.Code != http.StatusInsufficientStorage || !strings.Contains(response.Body.String(), catalog.ErrCapacity.Error()) {
		t.Fatalf("capacity response: %d %s", response.Code, response.Body.String())
	}
}
