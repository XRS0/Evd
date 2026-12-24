package personalhttp_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"evd/internal/application/personal"
	"evd/internal/infrastructure/corebridge"
	"evd/internal/transport/personalhttp"
)

type fixture struct {
	handler   http.Handler
	service   *personal.Service
	revoked   atomic.Bool
	authCalls atomic.Int64
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	f := &fixture{}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/auth/me" {
			http.NotFound(w, r)
			return
		}
		f.authCalls.Add(1)
		cookie, err := r.Cookie("evd_session")
		if err != nil || (cookie.Value != "a-token" && cookie.Value != "b-token") || (cookie.Value == "a-token" && f.revoked.Load()) {
			http.Error(w, "Unauthorized", http.StatusUnauthorized)
			return
		}
		id := "account-a"
		if cookie.Value == "b-token" {
			id = "account-b"
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"user": map[string]string{"id": id}})
	}))
	t.Cleanup(upstream.Close)
	root := t.TempDir()
	bridge, err := corebridge.New(upstream.URL, filepath.Join(root, "policies.json"))
	if err != nil {
		t.Fatal(err)
	}
	f.service, err = personal.NewService(filepath.Join(root, "personal"))
	if err != nil {
		t.Fatal(err)
	}
	f.handler = bridge.RequireAuth(personalhttp.NewHandler(f.service, corebridge.UserID))
	return f
}

func (f *fixture) request(method, token, account, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, "/api/personal", strings.NewReader(body))
	if token != "" {
		r.AddCookie(&http.Cookie{Name: "evd_session", Value: token})
	}
	if account != "" {
		r.Header.Set("X-EVD-Account-ID", account)
	}
	// These forged headers deliberately disagree with the real A session.
	r.Header.Set("X-User-ID", "account-b")
	r.Header.Set("X-Authenticated-User", "account-b")
	r.Header.Set("Content-Type", "application/json")
	response := httptest.NewRecorder()
	f.handler.ServeHTTP(response, r)
	return response
}

func snapshot(t *testing.T, response *httptest.ResponseRecorder) personal.Snapshot {
	t.Helper()
	if response.Code != http.StatusOK {
		t.Fatalf("HTTP %d: %s", response.Code, response.Body.String())
	}
	var value personal.Snapshot
	if err := json.Unmarshal(response.Body.Bytes(), &value); err != nil {
		t.Fatal(err)
	}
	if value.History == nil || value.WatchLater == nil {
		t.Fatalf("snapshot arrays are null: %s", response.Body.String())
	}
	if response.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("private history may be cached: %v", response.Header())
	}
	return value
}

const progressA = `{"operations":[{"id":"a-progress","at":100,"type":"progress","entry":{"path":"private-a.mp4","title":"Private A","currentTime":12,"duration":100,"lastWatchedAt":100}}]}`

func TestValidatedAccountsAndQueuedAccountPrecondition(t *testing.T) {
	f := newFixture(t)
	initial := snapshot(t, f.request(http.MethodPost, "a-token", "account-a", progressA))
	if len(initial.History) != 1 || initial.History[0].Path != "private-a.mp4" {
		t.Fatalf("real account write failed: %+v", initial)
	}
	// Another tab changed the shared cookie to B while A's queue was pending.
	// Header equality must be checked before the old queue can read/write B.
	wrongAccount := f.request(http.MethodPost, "b-token", "account-a", progressA)
	if wrongAccount.Code != http.StatusForbidden {
		t.Fatalf("A queue applied using B cookie: HTTP %d %s", wrongAccount.Code, wrongAccount.Body.String())
	}
	for _, account := range []string{"account-a", "account-b"} {
		state, err := f.service.Snapshot(account)
		if err != nil {
			t.Fatal(err)
		}
		want := 0
		if account == "account-a" {
			want = 1
		}
		if len(state.History) != want || state.Revision != int64(want) {
			t.Fatalf("account binding failure for %s: %+v", account, state)
		}
	}
	if response := f.request(http.MethodGet, "b-token", "account-a", ""); response.Code != http.StatusForbidden {
		t.Fatalf("GET account precondition ignored: HTTP %d", response.Code)
	}
	other := snapshot(t, f.request(http.MethodGet, "b-token", "account-b", ""))
	if other.Revision != 0 || len(other.History) != 0 {
		t.Fatalf("B read another account's history: %+v", other)
	}
	for _, method := range []string{http.MethodGet, http.MethodPost} {
		if response := f.request(method, "", "account-a", progressA); response.Code != http.StatusUnauthorized {
			t.Fatalf("identity headers authenticated %s without session: HTTP %d", method, response.Code)
		}
	}
}

func TestIdentityHeadersCannotChooseAccountAndRevocationIsImmediate(t *testing.T) {
	f := newFixture(t)
	snapshot(t, f.request(http.MethodPost, "a-token", "account-a", progressA))
	// X-User-ID and X-Authenticated-User are B, but only validated A is used.
	actual := snapshot(t, f.request(http.MethodGet, "a-token", "", ""))
	if len(actual.History) != 1 || actual.History[0].Path != "private-a.mp4" {
		t.Fatalf("caller header selected another identity: %+v", actual)
	}
	before := f.authCalls.Load()
	f.revoked.Store(true)
	response := f.request(http.MethodPost, "a-token", "account-a", `{"operations":[{"id":"after-revoke","at":200,"type":"clear_history"}]}`)
	if response.Code != http.StatusUnauthorized || f.authCalls.Load() != before+1 {
		t.Fatalf("revoked session was cached: HTTP %d authCalls=%d", response.Code, f.authCalls.Load())
	}
	state, err := f.service.Snapshot("account-a")
	if err != nil || len(state.History) != 1 || state.Revision != 1 {
		t.Fatalf("revoked request changed state: %+v, %v", state, err)
	}
}

func TestAccountMismatchRejectedBeforeReadingCorruptAccount(t *testing.T) {
	root := t.TempDir()
	service, err := personal.NewService(root)
	if err != nil {
		t.Fatal(err)
	}
	// The real bridge is exercised by the other authentication regressions;
	// here a fixed trusted context reader isolates precondition ordering.
	handler := personalhttp.NewHandler(service, func(context.Context) (string, bool) { return "account-b", true })
	// Any read will fail, but a mismatched account must still return403 first.
	if err := os.Remove(root); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(root, []byte("not a directory"), 0600); err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest(http.MethodPost, "/api/personal", strings.NewReader(progressA))
	r.Header.Set("X-EVD-Account-ID", "account-a")
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, r)
	if response.Code != http.StatusForbidden {
		t.Fatalf("mismatch reached account storage: HTTP %d %s", response.Code, response.Body.String())
	}
}

func TestMalformedOrOversizedOperationBatchCannotPartiallyCommit(t *testing.T) {
	f := newFixture(t)
	cases := []string{
		`{}`,
		`{"operations":null}`,
		`{"operations":[{"id":"bad-type","at":100,"type":"replace"}]}`,
		`{"operations":[{"id":"fraction","at":100.5,"type":"clear_history"}]}`,
		`{"operations":[]} {"operations":[]}`,
		`{"operations":[],"userId":"account-b"}`,
		`{"operations":[{"id":"valid","at":100,"type":"clear_history"},{"id":"invalid","at":101,"type":"later","path":"movie"}]}`,
	}
	for _, body := range cases {
		if response := f.request(http.MethodPost, "a-token", "account-a", body); response.Code != http.StatusBadRequest {
			t.Fatalf("invalid batch accepted: HTTP %d %s; body=%s", response.Code, response.Body.String(), body)
		}
	}
	operations := make([]personal.Operation, personal.MaxOperations+1)
	for i := range operations {
		operations[i] = personal.Operation{ID: fmt.Sprintf("op-%d", i), At: int64(i + 1), Type: "clear_history"}
	}
	body, err := json.Marshal(map[string]any{"operations": operations})
	if err != nil {
		t.Fatal(err)
	}
	if response := f.request(http.MethodPost, "a-token", "account-a", string(body)); response.Code != http.StatusBadRequest {
		t.Fatalf("unbounded operations accepted: HTTP %d", response.Code)
	}
	if response := f.request(http.MethodPost, "a-token", "", progressA); response.Code != http.StatusBadRequest {
		t.Fatalf("mutation without account precondition accepted: HTTP %d", response.Code)
	}
	state := snapshot(t, f.request(http.MethodGet, "a-token", "account-a", ""))
	if state.Revision != 0 || state.HistoryClearedAt != 0 || len(state.History) != 0 || len(state.WatchLater) != 0 {
		t.Fatalf("invalid batch partially committed: %+v", state)
	}
	response := f.request(http.MethodPost, "a-token", "account-a", `{"operations":[],"padding":"`+strings.Repeat("x", 8<<20)+`"}`)
	if response.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized request not bounded: HTTP %d %s", response.Code, response.Body.String())
	}
	// Valid operations still work after every rejected request.
	if value := snapshot(t, f.request(http.MethodPost, "a-token", "account-a", progressA)); len(value.History) != 1 {
		t.Fatalf("rejected requests poisoned subsequent commit: %+v", value)
	}
}

func TestSuccessfulIdempotentRetryAfterResponseLoss(t *testing.T) {
	f := newFixture(t)
	first := f.request(http.MethodPost, "a-token", "account-a", progressA)
	snapshot(t, first)
	retry := f.request(http.MethodPost, "a-token", "account-a", progressA)
	snapshot(t, retry)
	if !bytes.Equal(first.Body.Bytes(), retry.Body.Bytes()) {
		t.Fatalf("retry changed authoritative state: first=%s retry=%s", first.Body.String(), retry.Body.String())
	}
}
