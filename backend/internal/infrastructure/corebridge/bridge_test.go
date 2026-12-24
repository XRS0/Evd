package corebridge

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	authapp "evd/internal/application/auth"
	watchapp "evd/internal/application/watchparty"
	corehttp "evd/internal/transport/http"
)

type bridgeFixture struct {
	bridge        *Bridge
	server        *httptest.Server
	core          *httptest.Server
	auth          *authapp.Service
	watch         *watchapp.Service
	owner         authapp.User
	ownerToken    string
	viewerToken   string
	room          watchapp.Snapshot
	other         watchapp.Snapshot
	policyFile    string
	controls      atomic.Int64
	coreClosed    chan string
	productClosed chan string
}

type bridgeTestPaths struct{ root string }

func (p bridgeTestPaths) ResolveVideoPath(raw string) (string, string, error) {
	if raw != "movie.mp4" && raw != "other.mp4" {
		return "", "", os.ErrNotExist
	}
	return raw, filepath.Join(p.root, raw), nil
}
func (p bridgeTestPaths) MP4Paths(rel string) (string, string, string) {
	return p.root, filepath.Join(p.root, rel), "/hls/" + rel
}
func (p bridgeTestPaths) VideosRoot() string { return p.root }

func newBridgeFixture(t *testing.T) *bridgeFixture {
	t.Helper()
	root := t.TempDir()
	auth, err := authapp.NewService(filepath.Join(root, "users.json"), time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	owner, ownerToken, err := auth.Register("owner", "owner-password")
	if err != nil {
		t.Fatal(err)
	}
	_, viewerToken, err := auth.Register("viewer", "viewer-password")
	if err != nil {
		t.Fatal(err)
	}
	watch := watchapp.NewService()
	room, err := watch.CreateHub(owner.ID, owner.Username, "movie.mp4", 12, false)
	if err != nil {
		t.Fatal(err)
	}
	other, err := watch.CreateHub(owner.ID, owner.Username, "other.mp4", 0, false)
	if err != nil {
		t.Fatal(err)
	}
	f := &bridgeFixture{auth: auth, watch: watch, owner: owner, ownerToken: ownerToken, viewerToken: viewerToken, room: room, other: other,
		policyFile: filepath.Join(root, "product", "policies.json"), coreClosed: make(chan string, 16), productClosed: make(chan string, 16)}
	router := corehttp.NewRouter(corehttp.NewHandler(nil, nil, nil, bridgeTestPaths{root: root}, auth, watch), root)
	f.core = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/control") {
			f.controls.Add(1)
		}
		if strings.HasSuffix(r.URL.Path, "/events") {
			defer func() { f.coreClosed <- r.URL.Path }()
		}
		router.ServeHTTP(w, r)
	}))
	t.Cleanup(f.core.Close)
	f.bridge, err = New(f.core.URL, f.policyFile)
	if err != nil {
		t.Fatal(err)
	}
	handler := f.bridge.Handler()
	protected := f.bridge.RequireAuth(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	f.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/media/protected" {
			protected.ServeHTTP(w, r)
			return
		}
		if strings.HasSuffix(r.URL.Path, "/events") {
			defer func() { f.productClosed <- r.URL.Path }()
		}
		handler.ServeHTTP(w, r)
	}))
	t.Cleanup(f.server.Close)
	return f
}

func (f *bridgeFixture) request(t *testing.T, method, path, token, body string) (int, []byte, http.Header) {
	t.Helper()
	request, err := http.NewRequest(method, f.server.URL+path, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	if token != "" {
		request.AddCookie(&http.Cookie{Name: "evd_session", Value: token})
	}
	if body != "" {
		request.Header.Set("Content-Type", "application/json")
	}
	response, err := f.server.Client().Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	data, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	return response.StatusCode, data, response.Header
}

func expectStatus(t *testing.T, got, want int, body []byte) {
	t.Helper()
	if got != want {
		t.Fatalf("HTTP %d, want %d: %s", got, want, body)
	}
}

func (f *bridgeFixture) setMode(t *testing.T, roomID, token, mode string, revision int64, want int) []byte {
	t.Helper()
	status, body, _ := f.request(t, http.MethodPost, "/api/watch-hubs/"+roomID+"/control", token,
		fmt.Sprintf(`{"action":"set_control_mode","controlMode":%q,"expectedControlVersion":%d}`, mode, revision))
	expectStatus(t, status, want, body)
	return body
}

func decodedHub(t *testing.T, body []byte) map[string]json.RawMessage {
	t.Helper()
	var payload struct {
		Hub   map[string]json.RawMessage `json:"hub"`
		Event struct {
			Hub map[string]json.RawMessage `json:"hub"`
		} `json:"event"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		t.Fatal(err)
	}
	if payload.Hub != nil {
		return payload.Hub
	}
	if payload.Event.Hub != nil {
		return payload.Event.Hub
	}
	t.Fatalf("missing hub in response: %s", body)
	return nil
}

func assertPolicy(t *testing.T, hub map[string]json.RawMessage, mode string, revision int64) {
	t.Helper()
	var gotRevision int64
	if err := json.Unmarshal(hub["controlVersion"], &gotRevision); err != nil {
		t.Fatal(err)
	}
	if hubString(hub, "controlMode") != mode || gotRevision != revision {
		t.Fatalf("policy = %s/%d, want %s/%d", hubString(hub, "controlMode"), gotRevision, mode, revision)
	}
}

func TestRealCoreSessionsCookiesAndLogoutRemainAuthoritative(t *testing.T) {
	f := newBridgeFixture(t)
	for _, path := range []string{"/api/media/protected", "/api/watch-hubs/" + f.room.ID, "/api/watch-hubs/" + f.room.ID + "/events"} {
		status, body, _ := f.request(t, http.MethodGet, path, "", "")
		expectStatus(t, status, http.StatusUnauthorized, body)
	}
	status, body, _ := f.request(t, http.MethodPost, "/api/watch-hubs/"+f.room.ID+"/control", "", `{"action":"pause"}`)
	expectStatus(t, status, http.StatusUnauthorized, body)
	if f.controls.Load() != 0 {
		t.Fatal("unauthorized control reached core")
	}

	request, _ := http.NewRequest(http.MethodGet, f.server.URL+"/api/media/protected", nil)
	request.Header.Set("X-User-ID", f.owner.ID)
	request.Header.Set("X-Evd-User-ID", f.owner.ID)
	request.Header.Set("X-Authenticated-User", f.owner.ID)
	response, err := f.server.Client().Do(request)
	if err != nil {
		t.Fatal(err)
	}
	_ = response.Body.Close()
	if response.StatusCode != http.StatusUnauthorized {
		t.Fatal("identity headers bypassed session authentication")
	}

	status, body, _ = f.request(t, http.MethodGet, "/api/media/protected", f.ownerToken, "")
	expectStatus(t, status, http.StatusNoContent, body)
	// The bearer form is a pre-existing core API, not a private identity header.
	request, _ = http.NewRequest(http.MethodGet, f.server.URL+"/api/media/protected", nil)
	request.Header.Set("Authorization", "Bearer "+f.ownerToken)
	response, err = f.server.Client().Do(request)
	if err != nil {
		t.Fatal(err)
	}
	_ = response.Body.Close()
	if response.StatusCode != http.StatusNoContent {
		t.Fatalf("existing bearer session rejected: %d", response.StatusCode)
	}

	status, body, _ = f.request(t, http.MethodPost, "/api/auth/guest", "", "")
	expectStatus(t, status, http.StatusNotFound, body)
	status, body, headers := f.request(t, http.MethodPost, "/api/auth/register", "", `{"username":"cookie-user","password":"cookie-password"}`)
	expectStatus(t, status, http.StatusOK, body)
	cookies := (&http.Response{Header: headers}).Cookies()
	if len(cookies) != 1 || cookies[0].Name != "evd_session" || !cookies[0].HttpOnly || cookies[0].Path != "/" {
		t.Fatalf("core session cookie changed: %+v", cookies)
	}
	if _, err := f.auth.Authenticate(cookies[0].Value); err != nil {
		t.Fatalf("bridge issued a non-core session: %v", err)
	}
	status, body, _ = f.request(t, http.MethodPost, "/api/auth/logout", f.ownerToken, "")
	expectStatus(t, status, http.StatusOK, body)
	status, body, _ = f.request(t, http.MethodGet, "/api/media/protected", f.ownerToken, "")
	expectStatus(t, status, http.StatusUnauthorized, body)
	status, body, _ = f.request(t, http.MethodGet, "/api/watch-hubs/"+f.room.ID, f.ownerToken, "")
	expectStatus(t, status, http.StatusUnauthorized, body)
}

func TestRoomPolicyCASIsolationPersistenceAndControlAdmission(t *testing.T) {
	f := newBridgeFixture(t)
	status, body, _ := f.request(t, http.MethodGet, "/api/watch-hubs/"+f.room.ID, f.viewerToken, "")
	expectStatus(t, status, http.StatusOK, body)
	assertPolicy(t, decodedHub(t, body), "everyone", 0)
	body = f.setMode(t, f.room.ID, f.ownerToken, "host", 0, http.StatusOK)
	assertPolicy(t, decodedHub(t, body), "host", 1)
	var event struct {
		Event struct {
			Type string `json:"type"`
		} `json:"event"`
	}
	if err := json.Unmarshal(body, &event); err != nil || event.Event.Type != "policy" {
		t.Fatalf("not a standard policy event: %s", body)
	}
	current, _ := f.watch.GetHub(f.room.ID)
	if current.StateVersion != f.room.StateVersion || current.CurrentTime != f.room.CurrentTime {
		t.Fatal("policy changed canonical core playback")
	}
	f.setMode(t, f.room.ID, f.viewerToken, "everyone", 1, http.StatusForbidden)
	conflict := f.setMode(t, f.room.ID, f.ownerToken, "everyone", 0, http.StatusConflict)
	if !bytes.Contains(conflict, []byte(`"actualControlVersion":1`)) {
		t.Fatalf("conflict omitted actual policy revision: %s", conflict)
	}
	f.setMode(t, "missing-room", f.ownerToken, "host", 0, http.StatusNotFound)

	for _, action := range []string{"play", "pause", "seek", "ended", "change_rate", "video", " PLAY ", "set_wait_for_everyone"} {
		status, body, _ := f.request(t, http.MethodPost, "/api/watch-hubs/"+f.room.ID+"/control", f.viewerToken,
			fmt.Sprintf(`{"action":%q,"currentTime":20,"videoPath":"other.mp4","playbackRate":1.5,"waitForEveryone":false}`, action))
		expectStatus(t, status, http.StatusForbidden, body)
	}
	if f.controls.Load() != 0 {
		t.Fatalf("forbidden controls reached core %d times", f.controls.Load())
	}
	current, _ = f.watch.GetHub(f.room.ID)
	if current.StateVersion != f.room.StateVersion {
		t.Fatal("rejected controls changed the core room")
	}

	// Supplying a forged owner identity alongside a valid viewer session is not authorization.
	request, _ := http.NewRequest(http.MethodPost, f.server.URL+"/api/watch-hubs/"+f.room.ID+"/control",
		strings.NewReader(`{"action":"set_control_mode","controlMode":"everyone","expectedControlVersion":1}`))
	request.AddCookie(&http.Cookie{Name: "evd_session", Value: f.viewerToken})
	request.Header.Set("X-User-ID", f.owner.ID)
	response, err := f.server.Client().Do(request)
	if err != nil {
		t.Fatal(err)
	}
	_ = response.Body.Close()
	if response.StatusCode != http.StatusForbidden {
		t.Fatal("forged owner changed room policy")
	}

	status, body, _ = f.request(t, http.MethodPost, "/api/watch-hubs/"+f.other.ID+"/control", f.viewerToken, `{"action":"seek","currentTime":25}`)
	expectStatus(t, status, http.StatusOK, body)
	assertPolicy(t, decodedHub(t, body), "everyone", 0)
	status, body, _ = f.request(t, http.MethodPost, "/api/watch-hubs/"+f.room.ID+"/control", f.ownerToken, `{"action":"seek","currentTime":30}`)
	expectStatus(t, status, http.StatusOK, body)
	assertPolicy(t, decodedHub(t, body), "host", 1)
	status, body, _ = f.request(t, http.MethodPost, "/api/watch-hubs/"+f.room.ID+"/chat", f.viewerToken, `{"text":"chat is still available"}`)
	expectStatus(t, status, http.StatusOK, body)
	assertPolicy(t, decodedHub(t, body), "host", 1)

	reloaded, err := New(f.core.URL, f.policyFile)
	if err != nil {
		t.Fatal(err)
	}
	recorder := httptest.NewRecorder()
	request = httptest.NewRequest(http.MethodGet, "/api/watch-hubs/"+f.room.ID, nil)
	request.AddCookie(&http.Cookie{Name: "evd_session", Value: f.ownerToken})
	reloaded.Handler().ServeHTTP(recorder, request)
	expectStatus(t, recorder.Code, http.StatusOK, recorder.Body.Bytes())
	assertPolicy(t, decodedHub(t, recorder.Body.Bytes()), "host", 1)
	f.setMode(t, f.room.ID, f.ownerToken, "everyone", 1, http.StatusOK)
	status, body, _ = f.request(t, http.MethodPost, "/api/watch-hubs/"+f.room.ID+"/control", f.viewerToken, `{"action":"seek","currentTime":35}`)
	expectStatus(t, status, http.StatusOK, body)
	assertPolicy(t, decodedHub(t, body), "everyone", 2)
	status, body, _ = f.request(t, http.MethodPost, "/api/watch-hubs/"+f.room.ID+"/control", f.viewerToken, `{"action":"set_wait_for_everyone","waitForEveryone":false}`)
	expectStatus(t, status, http.StatusForbidden, body)
}

func TestCreateSnapshotsAndConcurrentPolicyCAS(t *testing.T) {
	f := newBridgeFixture(t)
	status, body, _ := f.request(t, http.MethodPost, "/api/watch-hubs", f.ownerToken, `{"videoPath":"movie.mp4","currentTime":17}`)
	expectStatus(t, status, http.StatusOK, body)
	created := decodedHub(t, body)
	assertPolicy(t, created, "everyone", 0)
	roomID := hubString(created, "id")
	var wg sync.WaitGroup
	results := make(chan int, 8)
	for i := 0; i < cap(results); i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			request, _ := http.NewRequest(http.MethodPost, f.server.URL+"/api/watch-hubs/"+roomID+"/control",
				strings.NewReader(`{"action":"set_control_mode","controlMode":"host","expectedControlVersion":0}`))
			request.AddCookie(&http.Cookie{Name: "evd_session", Value: f.ownerToken})
			response, err := f.server.Client().Do(request)
			if err != nil {
				results <- 0
				return
			}
			_, _ = io.Copy(io.Discard, response.Body)
			_ = response.Body.Close()
			results <- response.StatusCode
		}()
	}
	wg.Wait()
	close(results)
	accepted := 0
	for status := range results {
		if status == http.StatusOK {
			accepted++
		} else if status != http.StatusConflict {
			t.Fatalf("unexpected concurrent policy response: %d", status)
		}
	}
	if accepted != 1 {
		t.Fatalf("accepted %d writes to the same expected revision", accepted)
	}
	if f.controls.Load() != 0 {
		t.Fatal("product policy action was forwarded to the unaware core")
	}
}

type testStream struct {
	frames <-chan []byte
	cancel context.CancelFunc
	body   io.ReadCloser
}

func (f *bridgeFixture) stream(t *testing.T, roomID string) testStream {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	request, _ := http.NewRequestWithContext(ctx, http.MethodGet, f.server.URL+"/api/watch-hubs/"+roomID+"/events", nil)
	request.AddCookie(&http.Cookie{Name: "evd_session", Value: f.viewerToken})
	response, err := f.server.Client().Do(request)
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	if response.StatusCode != http.StatusOK {
		_ = response.Body.Close()
		cancel()
		t.Fatalf("stream returned HTTP %d", response.StatusCode)
	}
	if response.Header.Get("X-Accel-Buffering") != "no" {
		t.Fatal("SSE buffering was not disabled")
	}
	frames := make(chan []byte, 16)
	go func() {
		defer close(frames)
		scanner := bufio.NewScanner(response.Body)
		scanner.Buffer(make([]byte, 4096), maxSnapshotBytes)
		var frame bytes.Buffer
		for scanner.Scan() {
			_, _ = frame.WriteString(scanner.Text() + "\n")
			if scanner.Text() != "" {
				continue
			}
			data := append([]byte(nil), frame.Bytes()...)
			frame.Reset()
			select {
			case frames <- data:
			case <-ctx.Done():
				return
			}
		}
	}()
	t.Cleanup(func() { cancel(); _ = response.Body.Close() })
	return testStream{frames: frames, cancel: cancel, body: response.Body}
}

func streamEvent(t *testing.T, frames <-chan []byte, eventType string) map[string]json.RawMessage {
	t.Helper()
	timer := time.NewTimer(8 * time.Second)
	defer timer.Stop()
	for {
		select {
		case <-timer.C:
			t.Fatalf("timed out waiting for SSE %s", eventType)
		case frame, open := <-frames:
			if !open {
				t.Fatalf("stream closed before SSE %s", eventType)
			}
			if eventType == "heartbeat" && bytes.Contains(frame, []byte("event: heartbeat\n")) {
				return nil
			}
			var event map[string]json.RawMessage
			for _, line := range bytes.Split(frame, []byte{'\n'}) {
				if bytes.HasPrefix(line, []byte("data: ")) {
					_ = json.Unmarshal(line[6:], &event)
				}
			}
			if hubString(event, "type") == eventType {
				return event
			}
		}
	}
}

func waitStreamClosed(t *testing.T, closed <-chan string, roomID string) {
	t.Helper()
	select {
	case path := <-closed:
		if path != "/api/watch-hubs/"+roomID+"/events" {
			t.Fatalf("unexpected stream closed: %s", path)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("SSE cancellation did not release its handler")
	}
}

func TestSSEPolicyHeartbeatViewerIdentityReadinessAndCancellation(t *testing.T) {
	f := newBridgeFixture(t)
	stream := f.stream(t, f.room.ID)
	initial := streamEvent(t, stream.frames, "room_state")
	viewerID := hubString(initial, "viewerId")
	if viewerID == "" {
		t.Fatal("bridge lost the core viewerId")
	}
	initialJSON, _ := json.Marshal(initial)
	assertPolicy(t, decodedHub(t, initialJSON), "everyone", 0)
	f.setMode(t, f.room.ID, f.ownerToken, "host", 0, http.StatusOK)
	policy := streamEvent(t, stream.frames, "policy")
	policyJSON, _ := json.Marshal(policy)
	policyHub := decodedHub(t, policyJSON)
	assertPolicy(t, policyHub, "host", 1)
	current, _ := f.watch.GetHub(f.room.ID)
	if string(policyHub["stateVersion"]) != fmt.Sprint(current.StateVersion) {
		t.Fatal("policy event invented a core state version")
	}
	status, body, _ := f.request(t, http.MethodPost, "/api/watch-hubs/"+f.room.ID+"/readiness", f.viewerToken,
		fmt.Sprintf(`{"viewerId":%q,"videoPath":"movie.mp4","mediaVersion":1,"status":"ready","bufferedAheadSec":5,"latencyMs":20}`, viewerID))
	expectStatus(t, status, http.StatusNoContent, body)
	current, _ = f.watch.GetHub(f.room.ID)
	if len(current.Members) != 1 || current.Members[0].Status != "ready" {
		t.Fatal("host mode blocked the original readiness identity")
	}
	streamEvent(t, stream.frames, "heartbeat")

	// Another room's policy must never leak onto this subscription.
	f.setMode(t, f.other.ID, f.ownerToken, "host", 0, http.StatusOK)
	f.setMode(t, f.room.ID, f.ownerToken, "everyone", 1, http.StatusOK)
	policy = streamEvent(t, stream.frames, "policy")
	policyJSON, _ = json.Marshal(policy)
	policyHub = decodedHub(t, policyJSON)
	if hubString(policyHub, "id") != f.room.ID {
		t.Fatal("received a different room's policy")
	}
	assertPolicy(t, policyHub, "everyone", 2)
	stream.cancel()
	_ = stream.body.Close()
	waitStreamClosed(t, f.coreClosed, f.room.ID)
	waitStreamClosed(t, f.productClosed, f.room.ID)
	f.bridge.policies.mu.RLock()
	remaining := len(f.bridge.policies.subscribers)
	f.bridge.policies.mu.RUnlock()
	if remaining != 0 {
		t.Fatalf("disconnected SSE retained %d subscriber rooms", remaining)
	}
	current, _ = f.watch.GetHub(f.room.ID)
	if len(current.Members) != 0 {
		t.Fatal("disconnected bridge left a core viewer subscribed")
	}
}

func TestSSEOverlaysLatestPolicyWithoutChangingCoreFields(t *testing.T) {
	bridge, err := New("http://127.0.0.1:8080", filepath.Join(t.TempDir(), "policies.json"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := bridge.policies.set("room", "host", 0); err != nil {
		t.Fatal(err)
	}
	if _, err := bridge.policies.set("room", "everyone", 1); err != nil {
		t.Fatal(err)
	}
	frame := []byte("id: 91\nretry: 3000\n: comment\nevent: room\ndata: {\ndata: \"type\":\"room_state\",\"viewerId\":\"real-viewer\",\"hub\":{\"id\":\"room\",\"stateVersion\":9007199254740993,\"controlMode\":\"host\",\"controlVersion\":1,\"extension\":{\"keep\":true}}}\n\n")
	decorated, err := bridge.decorateSSEFrame(frame)
	if err != nil {
		t.Fatal(err)
	}
	for _, expected := range []string{"id: 91\n", "retry: 3000\n", ": comment\n", "event: room\n", `"viewerId":"real-viewer"`, `"stateVersion":9007199254740993`, `"controlVersion":2`, `"controlMode":"everyone"`, `"extension":{"keep":true}`} {
		if !bytes.Contains(decorated, []byte(expected)) {
			t.Fatalf("lost %q in %s", expected, decorated)
		}
	}
	heartbeat := []byte("event: heartbeat\ndata: {\"serverTimestampMs\":12345}\n\n")
	got, err := bridge.decorateSSEFrame(heartbeat)
	if err != nil || !bytes.Equal(got, heartbeat) {
		t.Fatalf("heartbeat changed: %s (%v)", got, err)
	}
}

func TestPolicyPersistenceFailureDoesNotPublishOrAdvanceRevision(t *testing.T) {
	store, err := openPolicyStore(filepath.Join(t.TempDir(), "policies.json"))
	if err != nil {
		t.Fatal(err)
	}
	updates, unsubscribe := store.subscribe("room")
	defer unsubscribe()
	// Renaming a file over a directory must fail even when tests run as root.
	store.file = t.TempDir()
	if _, err := store.set("room", "host", 0); err == nil {
		t.Fatal("policy update reported success without durable publication")
	}
	if got := store.get("room"); got.ControlMode != "everyone" || got.ControlVersion != 0 {
		t.Fatalf("failed commit became visible: %+v", got)
	}
	select {
	case <-updates:
		t.Fatal("failed commit broadcast a policy update")
	default:
	}
}

func TestNewRejectsUntrustedURLShapesAndCorruptPolicies(t *testing.T) {
	for _, target := range []string{"", "localhost:8080", "file:///tmp/core", "http://user:secret@core", "http://core?target=other", "http://core#fragment"} {
		if _, err := New(target, filepath.Join(t.TempDir(), "policies.json")); err == nil {
			t.Fatalf("accepted invalid trusted core URL %q", target)
		}
	}
	path := filepath.Join(t.TempDir(), "policies.json")
	if err := os.WriteFile(path, []byte(`{"version":1,"rooms":{"room":{"controlMode":"unknown","controlVersion":1}}}`), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := New("http://core", path); err == nil {
		t.Fatal("silently discarded invalid persisted permissions")
	}
}

func TestTrustedUpstreamPrefixAndIdentityHeaderRemoval(t *testing.T) {
	core := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		for _, name := range []string{"X-User-ID", "X-Evd-User-ID", "X-Authenticated-User", "X-Forwarded-Host"} {
			if r.Header.Get(name) != "" {
				t.Errorf("untrusted %s reached core", name)
			}
		}
		if r.Host == "attacker.invalid" {
			t.Error("caller Host replaced the trusted destination")
		}
		cookie, err := r.Cookie("evd_session")
		if err != nil || cookie.Value != "real-session" {
			http.Error(w, "Unauthorized", http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/core/api/auth/me":
			_, _ = io.WriteString(w, `{"user":{"id":"owner"}}`)
		case "/core/api/watch-hubs/room":
			_, _ = io.WriteString(w, `{"hub":{"id":"room","ownerId":"owner","stateVersion":7},"invitePath":"/watch-together?hub=room"}`)
		default:
			t.Errorf("unexpected upstream path %s", r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer core.Close()
	bridge, err := New(core.URL+"/core", filepath.Join(t.TempDir(), "policies.json"))
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"/api/watch-hubs/room", "/protected"} {
		request := httptest.NewRequest(http.MethodGet, path, nil)
		request.Host = "attacker.invalid"
		request.AddCookie(&http.Cookie{Name: "evd_session", Value: "real-session"})
		request.Header.Set("X-User-ID", "forged-owner")
		request.Header.Set("X-Evd-User-ID", "forged-owner")
		request.Header.Set("X-Authenticated-User", "forged-owner")
		request.Header.Set("X-Forwarded-Host", "attacker.invalid")
		recorder := httptest.NewRecorder()
		if path == "/protected" {
			bridge.RequireAuth(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) })).ServeHTTP(recorder, request)
			expectStatus(t, recorder.Code, http.StatusNoContent, recorder.Body.Bytes())
		} else {
			bridge.Handler().ServeHTTP(recorder, request)
			expectStatus(t, recorder.Code, http.StatusOK, recorder.Body.Bytes())
			assertPolicy(t, decodedHub(t, recorder.Body.Bytes()), "everyone", 0)
		}
	}
}

func TestQueuedControlHonorsRequestCancellation(t *testing.T) {
	f := newBridgeFixture(t)
	gate := f.bridge.roomGate(f.room.ID)
	gate.token <- struct{}{}
	defer func() { <-gate.token; f.bridge.releaseRoomGate(f.room.ID, gate) }()
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	request := httptest.NewRequest(http.MethodPost, "/api/watch-hubs/"+f.room.ID+"/control", strings.NewReader(`{"action":"pause"}`)).WithContext(ctx)
	request.AddCookie(&http.Cookie{Name: "evd_session", Value: f.ownerToken})
	recorder := httptest.NewRecorder()
	f.bridge.Handler().ServeHTTP(recorder, request)
	expectStatus(t, recorder.Code, http.StatusGatewayTimeout, recorder.Body.Bytes())
	if f.controls.Load() != 0 {
		t.Fatal("canceled queued control reached the core")
	}
}

type inspectingRoundTripper func(*http.Request) (*http.Response, error)

func (transport inspectingRoundTripper) RoundTrip(request *http.Request) (*http.Response, error) {
	return transport(request)
}

func TestUploadBodiesAreNotSubjectToWholeRequestDeadline(t *testing.T) {
	bridge, err := New("http://core", filepath.Join(t.TempDir(), "policies.json"))
	if err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		path    string
		bounded bool
	}{
		{path: "/api/upload"},
		{path: "/api/torrent/upload"},
		{path: "/api/videos", bounded: true},
		{path: "/api/watch-hubs/room", bounded: true},
	} {
		t.Run(test.path, func(t *testing.T) {
			bridge.proxy.Transport = inspectingRoundTripper(func(request *http.Request) (*http.Response, error) {
				deadline, bounded := request.Context().Deadline()
				if bounded != test.bounded {
					t.Fatalf("upstream request bounded=%v, want %v", bounded, test.bounded)
				}
				if bounded && time.Until(deadline) > requestTimeout {
					t.Fatal("ordinary API deadline exceeds its bound")
				}
				body, err := io.ReadAll(request.Body)
				if err != nil || string(body) != "upload bytes" {
					t.Fatalf("request body changed: %q (%v)", body, err)
				}
				return &http.Response{
					StatusCode: http.StatusNoContent,
					Header:     make(http.Header),
					Body:       io.NopCloser(strings.NewReader("")),
					Request:    request,
				}, nil
			})
			request := httptest.NewRequest(http.MethodPost, test.path, strings.NewReader("upload bytes"))
			request.AddCookie(&http.Cookie{Name: "evd_session", Value: "existing-session"})
			recorder := httptest.NewRecorder()
			bridge.Handler().ServeHTTP(recorder, request)
			expectStatus(t, recorder.Code, http.StatusNoContent, recorder.Body.Bytes())
		})
	}
}
