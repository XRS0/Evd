package devicehttp

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"evd/internal/infrastructure/corebridge"
)

const video = "Сериал/01.mkv"

type fixture struct {
	root   string
	server *httptest.Server
}

func setup(t *testing.T, lifetime time.Duration) fixture {
	t.Helper()
	core := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cookie, err := r.Cookie("evd_session")
		if r.URL.Path != "/api/auth/me" || err != nil || cookie.Value != "a" && cookie.Value != "b" {
			http.Error(w, "Unauthorized", http.StatusUnauthorized)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"user": map[string]string{"id": cookie.Value}})
	}))
	t.Cleanup(core.Close)
	bridge, err := corebridge.New(core.URL, filepath.Join(t.TempDir(), "policies.json"))
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "Сериал"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, video), []byte("media"), 0600); err != nil {
		t.Fatal(err)
	}
	h := New(root).(*handler)
	if lifetime != 0 {
		h.heartbeat = 10 * time.Millisecond
		h.lifetime = lifetime
	}
	server := httptest.NewServer(bridge.RequireAuth(h))
	server.Client().Timeout = 4 * time.Second
	t.Cleanup(server.Close)
	return fixture{root, server}
}

func (f fixture) request(t *testing.T, account, method, path, body string, want int) *http.Response {
	t.Helper()
	r, err := http.NewRequest(method, f.server.URL+"/api/devices/"+path, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	if account != "" {
		r.AddCookie(&http.Cookie{Name: "evd_session", Value: account})
	}
	r.Header.Set("X-User-Id", "a")
	r.Header.Set("Content-Type", "application/json")
	response, err := f.server.Client().Do(r)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { response.Body.Close() })
	if response.StatusCode != want {
		t.Fatalf("%s %s: got HTTP %d, want %d", method, path, response.StatusCode, want)
	}
	return response
}

func (f fixture) list(t *testing.T, account string) []device {
	t.Helper()
	resp := f.request(t, account, "GET", "list", "", 200)
	defer resp.Body.Close()
	var result struct{ Devices []device }
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil || result.Devices == nil {
		t.Fatalf("invalid list: %+v, %v", result, err)
	}
	if resp.Header.Get("Cache-Control") != "no-store" {
		t.Error("private device list is cacheable")
	}
	return result.Devices
}

type stream struct {
	body    io.ReadCloser
	scanner *bufio.Scanner
	id      string
}

type event struct {
	Type, ID, Path         string
	Position               *float64
	Token, MediaID, Action string
	Value                  *float64
	Active                 *bool
	State                  *playerState
}

func (s *stream) next(t *testing.T) event {
	t.Helper()
	for s.scanner.Scan() {
		line := s.scanner.Text()
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		var payload event
		if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "data:")), &payload); err != nil {
			t.Fatal(err)
		}
		return payload
	}
	t.Fatalf("stream ended: %v", s.scanner.Err())
	return event{}
}

func (f fixture) open(t *testing.T, account, name string) *stream {
	t.Helper()
	response := f.request(t, account, "GET", "events?name="+url.QueryEscape(name), "", 200)
	if response.Header.Get("Content-Type") != "text/event-stream" || response.Header.Get("X-Accel-Buffering") != "no" {
		t.Fatal(response.Header)
	}
	s := &stream{body: response.Body, scanner: bufio.NewScanner(response.Body)}
	hello := s.next(t)
	if hello.Type != "hello" || hello.ID == "" || hello.Position != nil {
		t.Fatalf("bad initial frame: %+v", hello)
	}
	s.id = hello.ID
	return s
}

func TestDevicesOnlyDeliverToTheSelectedLiveConnectionOfOneAccount(t *testing.T) {
	f := setup(t, 0)
	f.request(t, "", "GET", "list", "", 401)
	f.request(t, "", "GET", "events?name=TV", "", 401)
	f.request(t, "", "POST", "play", "{}", 401)
	first := f.open(t, "a", "Телевизор")
	second := f.open(t, "a", "Ноутбук")
	foreign := f.open(t, "b", "Телевизор")
	if first.id == second.id || first.id == foreign.id {
		t.Fatal("connection IDs must be unique")
	}
	want := []device{{second.id, "Ноутбук"}, {first.id, "Телевизор"}}
	if got := f.list(t, "a"); !slices.Equal(got, want) {
		t.Fatalf("wrong account A list: %v", got)
	}
	if got := f.list(t, "b"); !slices.Equal(got, []device{{foreign.id, "Телевизор"}}) {
		t.Fatalf("wrong account B list: %v", got)
	}
	body := fmt.Sprintf("{\"targetId\":%q,\"path\":%q,\"position\":42.5}", first.id, video)
	f.request(t, "b", "POST", "play", body, 404)
	f.request(t, "a", "POST", "play", body, 202)
	command := first.next(t)
	if command.Type != "play" || command.ID == "" || command.ID == first.id || command.Path != video || command.Position == nil || *command.Position != 42.5 {
		t.Fatalf("bad command: %+v", command)
	}
	f.request(t, "a", "POST", "play", fmt.Sprintf("{\"targetId\":%q,\"path\":%q}", first.id, video), 202)
	repeated := first.next(t)
	if repeated.ID == command.ID || repeated.Position == nil || *repeated.Position != 0 {
		t.Fatalf("bad repeat: %+v", repeated)
	}
	first.body.Close()
	until := time.Now().Add(time.Second)
	for len(f.list(t, "a")) != 1 {
		if time.Now().After(until) {
			t.Fatal("closed connection still listed")
		}
		time.Sleep(5 * time.Millisecond)
	}
	f.request(t, "a", "POST", "play", body, 404)
	if replacement := f.open(t, "a", "Телевизор"); replacement.id == first.id {
		t.Fatal("connection ID reused")
	}
}

func TestHeartbeatAndExpiryReleaseTheConnection(t *testing.T) {
	f := setup(t, 150*time.Millisecond)
	s := f.open(t, "a", "TV")
	heartbeat := false
	for s.scanner.Scan() {
		if s.scanner.Text() == ": heartbeat" {
			heartbeat = true
		}
	}
	if !heartbeat || s.scanner.Err() != nil {
		t.Fatalf("heartbeat %t, close %v", heartbeat, s.scanner.Err())
	}
	if got := f.list(t, "a"); len(got) != 0 {
		t.Fatalf("expired session still active: %+v", got)
	}
}

func TestDevicesRejectInvalidNamesAndPlaybackRequests(t *testing.T) {
	f := setup(t, 0)
	for _, name := range []string{"", "   ", "screen\n1", "display\u202e", strings.Repeat("я", 65), "\xff"} {
		f.request(t, "a", "GET", "events?name="+url.QueryEscape(name), "", 400)
	}
	f.request(t, "a", "GET", "events?name=one&name=two", "", 400)
	f.request(t, "a", "GET", "play", "", 405)
	f.request(t, "a", "POST", "events", "", 405)
	f.request(t, "a", "POST", "list", "", 405)
	f.request(t, "a", "GET", "unknown", "", 404)
	s := f.open(t, "a", "TV")
	if err := os.Symlink(filepath.Join(f.root, video), filepath.Join(f.root, "link.mp4")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(f.root, "Сериал"), filepath.Join(f.root, "directory")); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(f.root, "folder.mp4"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"", "/abs.mp4", "/Сериал/01.mkv", "../" + video, "Сериал/../" + video, "Сериал//01.mkv", "Сериал\\01.mkv", "missing.mp4", "link.mp4", "directory/01.mkv", "folder.mp4", "http://host/watch.mp4", "file:///tmp/1.mp4", "javascript:movie.mp4", video + "\x00"} {
		body, _ := json.Marshal(map[string]string{"targetId": s.id, "path": name})
		f.request(t, "a", "POST", "play", string(body), 400)
	}
	prefix := fmt.Sprintf("{\"targetId\":%q,\"path\":%q", s.id, video)
	for _, suffix := range []string{"", "} {}", "}" + strings.Repeat(" ", 8192), ",\"account\":\"b\"}", ",\"position\":null}", ",\"position\":-0.1}", ",\"position\":\"0\"}", ",\"position\":1e999}"} {
		f.request(t, "a", "POST", "play", prefix+suffix, 400)
	}
	f.request(t, "a", "POST", "play", fmt.Sprintf("{\"targetId\":\"bad\",\"path\":%q}", video), 400)
}

type deadlineWriter struct {
	*httptest.ResponseRecorder
	deadline time.Time
}

func (w *deadlineWriter) SetWriteDeadline(deadline time.Time) error {
	w.deadline = deadline
	return nil
}
func (w *deadlineWriter) FlushError() error {
	if w.deadline.IsZero() {
		panic("SSE write has no deadline")
	}
	return errors.New("client disconnected")
}

func TestWriteDeadlineClearsAfterFailedFlush(t *testing.T) {
	w := &deadlineWriter{ResponseRecorder: httptest.NewRecorder()}
	if writeFrame(w, []byte("data: {}\n\n")) || !w.deadline.IsZero() {
		t.Fatal("failed flush reported success or left deadline active")
	}
}
