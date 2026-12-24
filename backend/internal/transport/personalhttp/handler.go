package personalhttp

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"

	"evd/internal/application/personal"
)

const maxRequestBytes = 8 << 20

// NewHandler handles the full /api/personal path. Mount it behind
// bridge.RequireAuth and pass corebridge.UserID; no request header authenticates
// or selects an account. X-EVD-Account-ID is only an equality precondition that
// binds a queued mutation to the account for which the client created it.
func NewHandler(service *personal.Service, userID func(context.Context) (string, bool)) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.URL.Path != "/api/personal" {
			http.NotFound(w, r)
			return
		}
		if userID == nil {
			writeError(w, http.StatusUnauthorized, "Unauthorized")
			return
		}
		account, ok := userID(r.Context())
		if !ok || account == "" {
			writeError(w, http.StatusUnauthorized, "Unauthorized")
			return
		}
		expected := r.Header.Get("X-EVD-Account-ID")
		if expected != "" && expected != account {
			writeError(w, http.StatusForbidden, "Account changed; refresh authentication before synchronizing")
			return
		}
		var snapshot personal.Snapshot
		var err error
		switch r.Method {
		case http.MethodGet:
			snapshot, err = service.Snapshot(account)
		case http.MethodPost:
			if expected == "" {
				writeError(w, http.StatusBadRequest, "X-EVD-Account-ID account precondition is required")
				return
			}
			r.Body = http.MaxBytesReader(w, r.Body, maxRequestBytes)
			defer r.Body.Close()
			decoder := json.NewDecoder(r.Body)
			decoder.DisallowUnknownFields()
			var payload struct {
				Operations *[]personal.Operation `json:"operations"`
			}
			if err := decoder.Decode(&payload); err != nil {
				writeDecodeError(w, err)
				return
			}
			var extra any
			if err := decoder.Decode(&extra); err != io.EOF {
				if err == nil {
					err = errors.New("multiple JSON values")
				}
				writeDecodeError(w, err)
				return
			}
			if payload.Operations == nil {
				writeError(w, http.StatusBadRequest, "operations array is required")
				return
			}
			snapshot, err = service.Apply(account, *payload.Operations)
		default:
			w.Header().Set("Allow", "GET, POST")
			writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
			return
		}
		if err != nil {
			switch {
			case errors.Is(err, personal.ErrUnauthenticated):
				writeError(w, http.StatusUnauthorized, "Unauthorized")
			case errors.Is(err, personal.ErrInvalid):
				writeError(w, http.StatusBadRequest, err.Error())
			default:
				writeError(w, http.StatusInternalServerError, "Personal data could not be persisted or loaded")
			}
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(snapshot)
	})
}

func writeDecodeError(w http.ResponseWriter, err error) {
	var sizeError *http.MaxBytesError
	if errors.As(err, &sizeError) {
		writeError(w, http.StatusRequestEntityTooLarge, "Personal request is too large")
		return
	}
	writeError(w, http.StatusBadRequest, "Invalid personal request JSON")
}

func writeError(w http.ResponseWriter, status int, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(struct {
		Error string `json:"error"`
	}{Error: message})
}
