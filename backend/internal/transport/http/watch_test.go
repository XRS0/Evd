package http

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	authapp "evd/internal/application/auth"
	watchpartyapp "evd/internal/application/watchparty"
	"github.com/gorilla/mux"
)

func TestControlWatchHubConflictReturnsJSON(t *testing.T) {
	t.Parallel()

	service := watchpartyapp.NewService()
	room, err := service.CreateHub("owner", "Owner", "movie.mp4", 12, false)
	if err != nil {
		t.Fatal(err)
	}
	handler := &Handler{watch: service}
	request := httptest.NewRequest(http.MethodPost, "/watch/"+room.ID+"/control", strings.NewReader(`{"action":"play","expectedVersion":0}`))
	request = mux.SetURLVars(request, map[string]string{"id": room.ID})
	request = request.WithContext(context.WithValue(request.Context(), userContextKey, authapp.User{ID: "viewer", Username: "Viewer"}))
	recorder := httptest.NewRecorder()
	handler.ControlWatchHub(recorder, request)
	response := recorder.Result()
	defer response.Body.Close()

	if response.StatusCode != http.StatusConflict {
		t.Fatalf("status = %d, want 409", response.StatusCode)
	}
	if contentType := response.Header.Get("Content-Type"); contentType != "application/json" {
		t.Fatalf("Content-Type = %q, want application/json", contentType)
	}
	var payload struct {
		ActualVersion int64 `json:"actualVersion"`
	}
	if err := json.NewDecoder(response.Body).Decode(&payload); err != nil {
		t.Fatal(err)
	}
	if payload.ActualVersion != room.StateVersion {
		t.Fatalf("conflict version = %d, want %d", payload.ActualVersion, room.StateVersion)
	}
	current, err := service.GetHub(room.ID)
	if err != nil {
		t.Fatal(err)
	}
	if current.Playing || current.CurrentTime != 12 || current.StateVersion != room.StateVersion {
		t.Fatalf("stale command changed playback: %+v", current)
	}
}

func TestReadinessEndpointEnforcesLiveSubscriptionOwnership(t *testing.T) {
	t.Parallel()
	service := watchpartyapp.NewService()
	room, err := service.CreateHub("owner", "Owner", "movie.mp4", 12, false)
	if err != nil {
		t.Fatal(err)
	}
	other, err := service.CreateHub("owner", "Owner", "other.mp4", 0, false)
	if err != nil {
		t.Fatal(err)
	}
	events, done, err := service.Subscribe(room.ID, "viewer", "Viewer")
	if err != nil {
		t.Fatal(err)
	}
	defer done()
	initial := <-events
	handler := &Handler{watch: service}

	// Exercise the registered route, not only the handler's auth guard.
	unauthenticated := httptest.NewRecorder()
	NewRouter(handler, t.TempDir()).ServeHTTP(unauthenticated,
		httptest.NewRequest(http.MethodPost, "/api/watch-hubs/"+room.ID+"/readiness", strings.NewReader(`{}`)))
	if unauthenticated.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated readiness route returned %d", unauthenticated.Code)
	}

	base := watchpartyapp.ReadinessInput{
		ViewerID: initial.ViewerID, VideoPath: room.VideoPath, MediaVersion: room.MediaVersion,
		Status: watchpartyapp.ReadinessReady, BufferedAheadSec: 5, LatencyMs: 20,
	}
	for _, tc := range []struct {
		name   string
		hubID  string
		userID string
		edit   func(*watchpartyapp.ReadinessInput)
		status int
	}{
		{name: "foreign user", hubID: room.ID, userID: "other", status: http.StatusForbidden},
		{name: "foreign room", hubID: other.ID, userID: "viewer", status: http.StatusForbidden},
		{name: "unknown subscription", hubID: room.ID, userID: "viewer", status: http.StatusForbidden,
			edit: func(input *watchpartyapp.ReadinessInput) { input.ViewerID = "zzzzzzzzzzzz" }},
		{name: "missing room", hubID: "missing-room", userID: "viewer", status: http.StatusNotFound},
		{name: "malformed identity", hubID: room.ID, userID: "viewer", status: http.StatusBadRequest,
			edit: func(input *watchpartyapp.ReadinessInput) { input.ViewerID = "../invalid" }},
		{name: "client cannot declare away", hubID: room.ID, userID: "viewer", status: http.StatusBadRequest,
			edit: func(input *watchpartyapp.ReadinessInput) { input.Status = watchpartyapp.ReadinessAway }},
		{name: "negative buffer", hubID: room.ID, userID: "viewer", status: http.StatusBadRequest,
			edit: func(input *watchpartyapp.ReadinessInput) { input.BufferedAheadSec = -1 }},
		{name: "unbounded latency", hubID: room.ID, userID: "viewer", status: http.StatusBadRequest,
			edit: func(input *watchpartyapp.ReadinessInput) { input.LatencyMs = 1e10 }},
		{name: "obsolete video ignored", hubID: room.ID, userID: "viewer", status: http.StatusNoContent,
			edit: func(input *watchpartyapp.ReadinessInput) { input.VideoPath = "old.mp4" }},
		{name: "wrong generation ignored", hubID: room.ID, userID: "viewer", status: http.StatusNoContent,
			edit: func(input *watchpartyapp.ReadinessInput) { input.MediaVersion++ }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			input := base
			if tc.edit != nil {
				tc.edit(&input)
			}
			payload, err := json.Marshal(input)
			if err != nil {
				t.Fatal(err)
			}
			request := httptest.NewRequest(http.MethodPost, "/api/watch-hubs/"+tc.hubID+"/readiness", strings.NewReader(string(payload)))
			request = mux.SetURLVars(request, map[string]string{"id": tc.hubID})
			request = request.WithContext(context.WithValue(request.Context(), userContextKey, authapp.User{ID: tc.userID, Username: tc.userID}))
			recorder := httptest.NewRecorder()
			handler.ReportWatchHubReadiness(recorder, request)
			if recorder.Code != tc.status {
				t.Fatalf("status = %d, want %d: %s", recorder.Code, tc.status, recorder.Body.String())
			}
			current, err := service.GetHub(room.ID)
			if err != nil {
				t.Fatal(err)
			}
			if current.PresenceVersion != initial.Hub.PresenceVersion ||
				len(current.Members) != 1 || current.Members[0].Status != watchpartyapp.ReadinessLoading {
				t.Fatalf("rejected/obsolete report changed presence: %+v", current)
			}
		})
	}
	payload, err := json.Marshal(base)
	if err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodPost, "/readiness", strings.NewReader(string(payload)))
	request = mux.SetURLVars(request, map[string]string{"id": room.ID})
	request = request.WithContext(context.WithValue(request.Context(), userContextKey, authapp.User{ID: "viewer", Username: "Viewer"}))
	recorder := httptest.NewRecorder()
	handler.ReportWatchHubReadiness(recorder, request)
	current, err := service.GetHub(room.ID)
	if err != nil {
		t.Fatal(err)
	}
	if recorder.Code != http.StatusNoContent || recorder.Body.Len() != 0 ||
		current.Members[0].Status != watchpartyapp.ReadinessReady {
		t.Fatalf("valid owned report was not accepted: status=%d room=%+v", recorder.Code, current)
	}
}

func TestWaitingPolicyRequiresOwnerAndExpectedVersion(t *testing.T) {
	t.Parallel()
	service := watchpartyapp.NewService()
	room, err := service.CreateHub("owner", "Owner", "movie.mp4", 12, false)
	if err != nil {
		t.Fatal(err)
	}
	handler := &Handler{watch: service}
	for _, tc := range []struct {
		name   string
		userID string
		body   string
		status int
	}{
		{name: "viewer forbidden", userID: "viewer", body: `{"action":"set_wait_for_everyone","waitForEveryone":false,"expectedVersion":1}`, status: http.StatusForbidden},
		{name: "owner conflict", userID: "owner", body: `{"action":"set_wait_for_everyone","waitForEveryone":false,"expectedVersion":0}`, status: http.StatusConflict},
		{name: "missing policy", userID: "owner", body: `{"action":"set_wait_for_everyone","expectedVersion":1}`, status: http.StatusBadRequest},
	} {
		t.Run(tc.name, func(t *testing.T) {
			request := httptest.NewRequest(http.MethodPost, "/control", strings.NewReader(tc.body))
			request = mux.SetURLVars(request, map[string]string{"id": room.ID})
			request = request.WithContext(context.WithValue(request.Context(), userContextKey, authapp.User{ID: tc.userID, Username: tc.userID}))
			recorder := httptest.NewRecorder()
			handler.ControlWatchHub(recorder, request)
			if recorder.Code != tc.status {
				t.Fatalf("status = %d, want %d: %s", recorder.Code, tc.status, recorder.Body.String())
			}
			current, err := service.GetHub(room.ID)
			if err != nil {
				t.Fatal(err)
			}
			if !current.WaitForEveryone || current.StateVersion != room.StateVersion {
				t.Fatalf("rejected policy changed the room: %+v", current)
			}
		})
	}
	request := httptest.NewRequest(http.MethodPost, "/control",
		strings.NewReader(`{"action":"set_wait_for_everyone","waitForEveryone":false,"expectedVersion":1}`))
	request = mux.SetURLVars(request, map[string]string{"id": room.ID})
	request = request.WithContext(context.WithValue(request.Context(), userContextKey, authapp.User{ID: "owner", Username: "Owner"}))
	recorder := httptest.NewRecorder()
	handler.ControlWatchHub(recorder, request)
	current, err := service.GetHub(room.ID)
	if err != nil {
		t.Fatal(err)
	}
	if recorder.Code != http.StatusOK || current.WaitForEveryone || current.Status != watchpartyapp.StatusPaused {
		t.Fatalf("owner policy did not preserve a paused room: status=%d room=%+v", recorder.Code, current)
	}
}
