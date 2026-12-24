// Package cataloghttp exposes the product catalogue. Authentication belongs to
// the trusted core bridge wrapping this handler, never to request identity headers.
package cataloghttp

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"

	"evd/internal/application/catalog"
)

type handler struct{ service *catalog.Service }

func NewHandler(service *catalog.Service) http.Handler { return &handler{service: service} }

func (h *handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "private, no-cache")
	switch {
	case r.URL.Path == "/api/media/details":
		if !allow(w, r, http.MethodGet) {
			return
		}
		details, err := h.service.Details(r.Context(), r.URL.Query().Get("path"))
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, details)
	case r.URL.Path == "/api/media/thumbnail":
		if !allow(w, r, http.MethodGet, http.MethodHead) {
			return
		}
		path, err := h.service.Thumbnail(r.Context(), r.URL.Query().Get("path"))
		if err != nil {
			writeError(w, err)
			return
		}
		serveMedia(w, r, path, "image/jpeg")
	case r.URL.Path == "/api/media/subtitles":
		if !allow(w, r, http.MethodGet, http.MethodHead) {
			return
		}
		index, err := strconv.Atoi(r.URL.Query().Get("stream"))
		if err != nil || index < 0 {
			writeError(w, catalog.ErrInvalid)
			return
		}
		path, err := h.service.Subtitles(r.Context(), r.URL.Query().Get("path"), index)
		if err != nil {
			writeError(w, err)
			return
		}
		serveMedia(w, r, path, "text/vtt; charset=utf-8")
	case r.URL.Path == "/api/media/prepare":
		if !allow(w, r, http.MethodPost) {
			return
		}
		defer r.Body.Close()
		r.Body = http.MaxBytesReader(w, r.Body, 16*1024)
		decoder := json.NewDecoder(r.Body)
		decoder.DisallowUnknownFields()
		var selection catalog.Selection
		if err := decoder.Decode(&selection); err != nil {
			writeError(w, catalog.ErrInvalid)
			return
		}
		if err := decoder.Decode(&struct{}{}); err != io.EOF {
			writeError(w, catalog.ErrInvalid)
			return
		}
		job, err := h.service.Prepare(r.Context(), selection)
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, job)
	case strings.HasPrefix(r.URL.Path, "/api/media/preparations/"):
		if !allow(w, r, http.MethodGet) {
			return
		}
		job, err := h.service.Preparation(r.Context(), strings.TrimPrefix(r.URL.Path, "/api/media/preparations/"))
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, job)
	case strings.HasPrefix(r.URL.Path, "/api/media/renditions/"):
		if !allow(w, r, http.MethodGet, http.MethodHead) {
			return
		}
		file, release, err := h.service.OpenRendition(r.Context(), strings.TrimPrefix(r.URL.Path, "/api/media/renditions/"))
		if err != nil {
			writeError(w, err)
			return
		}
		defer release()
		serveOpenMedia(w, r, file, "video/mp4")
	default:
		writeError(w, catalog.ErrNotFound)
	}
}

func allow(w http.ResponseWriter, r *http.Request, methods ...string) bool {
	for _, method := range methods {
		if r.Method == method {
			return true
		}
	}
	w.Header().Set("Allow", strings.Join(methods, ", "))
	writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
	return false
}

func serveMedia(w http.ResponseWriter, r *http.Request, path, contentType string) {
	file, err := os.Open(path)
	if err != nil {
		writeError(w, err)
		return
	}
	defer file.Close()
	serveOpenMedia(w, r, file, contentType)
}

func serveOpenMedia(w http.ResponseWriter, r *http.Request, file *os.File, contentType string) {
	info, err := file.Stat()
	if err != nil {
		writeError(w, err)
		return
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("ETag", `"`+info.Name()+"-"+strconv.FormatInt(info.Size(), 16)+`"`)
	// ServeContent provides HEAD, conditional requests and byte ranges on an
	// already-open inode, so LRU eviction cannot interrupt an active stream.
	http.ServeContent(w, r, info.Name(), info.ModTime(), file)
}

func writeJSON(w http.ResponseWriter, status int, value interface{}) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func writeError(w http.ResponseWriter, err error) {
	status := http.StatusInternalServerError
	switch {
	case errors.Is(err, catalog.ErrInvalid):
		status = http.StatusBadRequest
	case errors.Is(err, catalog.ErrNotFound), errors.Is(err, os.ErrNotExist):
		status = http.StatusNotFound
	case errors.Is(err, catalog.ErrNotReady), errors.Is(err, catalog.ErrSourceChanged):
		status = http.StatusConflict
	case errors.Is(err, catalog.ErrBusy):
		status = http.StatusTooManyRequests
		w.Header().Set("Retry-After", "3")
	case errors.Is(err, catalog.ErrCapacity):
		status = http.StatusInsufficientStorage
	case errors.Is(err, context.DeadlineExceeded):
		status = http.StatusGatewayTimeout
	case errors.Is(err, context.Canceled):
		status = http.StatusRequestTimeout
	}
	writeJSON(w, status, map[string]string{"error": err.Error()})
}
