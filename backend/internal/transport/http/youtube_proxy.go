package http

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strings"

	youtubeapp "evd/internal/application/youtube"
)

func (h *Handler) GetYouTubeProxy(w http.ResponseWriter, r *http.Request) {
	settings, err := h.youtube.GetProxy(r.Context())
	writeProxySettings(w, settings, err)
}

func (h *Handler) CheckYouTubeProxy(w http.ResponseWriter, r *http.Request) {
	handleProxyPort(w, r, h.youtube.CheckProxy)
}

func (h *Handler) SetYouTubeProxy(w http.ResponseWriter, r *http.Request) {
	handleProxyPort(w, r, h.youtube.SetProxy)
}

func handleProxyPort(w http.ResponseWriter, r *http.Request, action func(context.Context, int) (youtubeapp.ProxySettings, error)) {
	if !SameOriginRequest(r) {
		http.Error(w, "Запрос с другого сайта запрещён.", http.StatusForbidden)
		return
	}
	contentType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || len(r.Header.Values("Content-Type")) != 1 || contentType != "application/json" {
		http.Error(w, "Требуется формат application/json.", http.StatusUnsupportedMediaType)
		return
	}

	// Require exactly one lowercase port field. A struct decode alone would
	// silently accept duplicate keys, alternate casing or trailing JSON.
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024))
	expect := func(want any) bool {
		got, err := decoder.Token()
		return err == nil && got == want
	}
	var port int
	if !expect(json.Delim('{')) || !expect("port") || decoder.Decode(&port) != nil ||
		!youtubeapp.ValidPort(port) || !expect(json.Delim('}')) || decoder.Decode(new(any)) != io.EOF {
		http.Error(w, "Укажите только целый номер порта от 1 до 65535.", http.StatusBadRequest)
		return
	}
	settings, err := action(r.Context(), port)
	writeProxySettings(w, settings, err)
}

func SameOriginRequest(r *http.Request) bool {
	if sites := r.Header.Values("Sec-Fetch-Site"); len(sites) > 0 && (len(sites) != 1 || sites[0] != "same-origin") {
		return false
	}
	origins := r.Header.Values("Origin")
	if len(origins) == 0 {
		return true // Authenticated non-browser clients may omit browser headers.
	}
	// TLS terminates before the core. Compare the public Host including its
	// port, never the caller's X-Forwarded-Host.
	origin, err := url.Parse(origins[0])
	return len(origins) == 1 && err == nil && (origin.Scheme == "https" || origin.Scheme == "http") &&
		origin.User == nil && origin.Host != "" && strings.EqualFold(origin.Host, r.Host) &&
		origin.Path == "" && origin.RawQuery == "" && origin.Fragment == ""
}

func writeProxySettings(w http.ResponseWriter, settings youtubeapp.ProxySettings, err error) {
	w.Header().Set("Cache-Control", "no-store")
	switch {
	case err == nil:
		writeJSON(w, settings)
	case errors.Is(err, youtubeapp.ErrInvalidPort):
		http.Error(w, "Этот порт не входит в список разрешённых.", http.StatusBadRequest)
	case errors.Is(err, youtubeapp.ErrProxySave):
		http.Error(w, "Не удалось сохранить порт прокси.", http.StatusInternalServerError)
	default:
		http.Error(w, "Прокси YouTube недоступен. Повторите попытку позже.", http.StatusServiceUnavailable)
	}
}
