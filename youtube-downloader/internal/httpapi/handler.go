package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"evd-youtube-downloader/internal/jobs"
	"evd-youtube-downloader/internal/ytdlp"
)

const maxRequestBody = 1 << 20

type jobService interface {
	Ready(context.Context) error
	Start(jobs.Request) (jobs.Job, error)
	Inspect(context.Context, string, int) (jobs.Options, error)
	Get(string) (jobs.Job, error)
}

type proxyService interface {
	Settings() ytdlp.ProxySettings
	Check(context.Context, int, bool) (ytdlp.ProxySettings, error)
}

// API exposes the internal download-job contract to the main backend.
type API struct {
	jobs  jobService
	proxy proxyService
}

// New returns an internal HTTP API handler.
func New(service jobService, proxy proxyService) http.Handler {
	return &API{jobs: service, proxy: proxy}
}

func (a *API) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	switch {
	case r.URL.Path == "/healthz" && (r.Method == http.MethodGet || r.Method == http.MethodHead):
		a.health(w, r)
	case r.URL.Path == "/proxy" && r.Method == http.MethodGet:
		writeJSON(w, http.StatusOK, a.proxy.Settings())
	case (r.URL.Path == "/proxy" || r.URL.Path == "/proxy/check") && r.Method == http.MethodPost:
		a.checkProxy(w, r)
	case (r.URL.Path == "/jobs" || r.URL.Path == "/options") && r.Method == http.MethodPost:
		a.start(w, r)
	case strings.HasPrefix(r.URL.Path, "/jobs/") && r.Method == http.MethodGet:
		a.get(w, r)
	default:
		http.NotFound(w, r)
	}
}

func (a *API) checkProxy(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Port int `json:"port"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&input); err != nil || ensureJSONEnd(decoder) != nil {
		http.Error(w, "Invalid request body", http.StatusBadRequest)
		return
	}
	settings, err := a.proxy.Check(r.Context(), input.Port, r.URL.Path == "/proxy")
	if err != nil {
		status := http.StatusInternalServerError
		switch {
		case errors.Is(err, ytdlp.ErrProxyPort):
			status = http.StatusBadRequest
		case errors.Is(err, ytdlp.ErrProxyUnavailable):
			status = http.StatusServiceUnavailable
		}
		http.Error(w, err.Error(), status)
		return
	}
	writeJSON(w, http.StatusOK, settings)
}

func (a *API) health(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
	defer cancel()
	if err := a.jobs.Ready(ctx); err != nil {
		http.Error(w, err.Error(), http.StatusServiceUnavailable)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (a *API) start(w http.ResponseWriter, r *http.Request) {
	var input jobs.Request
	r.Body = http.MaxBytesReader(w, r.Body, maxRequestBody)
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&input); err != nil {
		http.Error(w, "Invalid request body", http.StatusBadRequest)
		return
	}
	if err := ensureJSONEnd(decoder); err != nil {
		http.Error(w, "Invalid request body", http.StatusBadRequest)
		return
	}
	if r.URL.Path == "/options" {
		options, err := a.jobs.Inspect(r.Context(), input.URL, input.Port)
		if err != nil {
			writeFailure(w, err)
			return
		}
		writeJSON(w, http.StatusOK, options)
		return
	}
	job, err := a.jobs.Start(input)
	if err != nil {
		writeFailure(w, err)
		return
	}
	writeJSON(w, http.StatusAccepted, job)
}

func (a *API) get(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimPrefix(r.URL.Path, "/jobs/")
	if id == "" || strings.Contains(id, "/") {
		http.NotFound(w, r)
		return
	}
	job, err := a.jobs.Get(id)
	if err != nil {
		if errors.Is(err, jobs.ErrNotFound) {
			http.Error(w, err.Error(), http.StatusNotFound)
			return
		}
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, job)
}

func ensureJSONEnd(decoder *json.Decoder) error {
	var extra any
	if err := decoder.Decode(&extra); !errors.Is(err, io.EOF) {
		if err == nil {
			return errors.New("multiple JSON values")
		}
		return err
	}
	return nil
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeFailure(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, jobs.ErrInvalidURL):
		http.Error(w, "Вставьте ссылку на одно видео YouTube.", 400)
	case errors.Is(err, jobs.ErrSelection), errors.Is(err, ytdlp.ErrProxyPort):
		http.Error(w, "Проверьте параметры загрузки и порт.", 400)
	case errors.Is(err, jobs.ErrBusy):
		http.Error(w, "Загрузчик занят. Повторите попытку чуть позже.", 429)
	case errors.Is(err, jobs.ErrUnavailable):
		http.Error(w, "Сервис YouTube временно недоступен.", 503)
	default:
		http.Error(w, jobs.PublicMessage(err), 422)
	}
}
