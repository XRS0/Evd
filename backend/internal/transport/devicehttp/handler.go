// Package devicehttp relays playback requests between live connections of one account.
package devicehttp

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"evd/internal/domain/media"
	"evd/internal/infrastructure/corebridge"
)

const writeTimeout = 3 * time.Second

type device struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type connection struct {
	device
	ctx     context.Context
	cancel  context.CancelFunc
	token   string
	send    chan delivery
	observe chan bool

	// Protected by handler.mu. State belongs only to this connection.
	watchers map[chan struct{}]struct{}
	state    *playerState
	frame    []byte
}

type delivery struct {
	frame   []byte
	written chan bool
}

type handler struct {
	root                string
	heartbeat, lifetime time.Duration
	mu                  sync.Mutex
	accounts            map[string]map[string]*connection
}

// New must be mounted behind corebridge.RequireAuth. Each connection checks the
// session and receives its own reporting token, even with a stable device ID.
func New(root string) http.Handler {
	return &handler{root: root, heartbeat: 10 * time.Second, lifetime: 2 * time.Minute, accounts: make(map[string]map[string]*connection)}
}

func (h *handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	account, ok := corebridge.UserID(r.Context())
	if !ok {
		http.Error(w, "Unauthorized", http.StatusUnauthorized)
		return
	}
	var serve func(http.ResponseWriter, *http.Request, string)
	method := http.MethodGet
	switch r.URL.Path {
	case "/api/devices/events":
		serve = h.events
	case "/api/devices/list":
		serve = h.list
	case "/api/devices/watch":
		serve = h.watch
	case "/api/devices/play":
		method, serve = http.MethodPost, h.play
	case "/api/devices/state":
		method, serve = http.MethodPost, h.state
	case "/api/devices/control":
		method, serve = http.MethodPost, h.control
	default:
		http.NotFound(w, r)
		return
	}
	if r.Method != method {
		w.Header().Set("Allow", method)
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	serve(w, r, account)
}

func randomID() (string, error) {
	var id [16]byte
	if _, err := rand.Read(id[:]); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(id[:]), nil
}

func validID(id string) bool {
	if len(id) != 22 {
		return false
	}
	raw, err := base64.RawURLEncoding.Strict().DecodeString(id)
	return err == nil && len(raw) == 16
}

func deviceID(account, key string) (string, error) {
	if key == "" {
		return randomID()
	}
	digest := sha256.Sum256([]byte("evd-device-v1\x00" + account + "\x00" + key))
	return base64.RawURLEncoding.EncodeToString(digest[:16]), nil
}

func (h *handler) list(w http.ResponseWriter, _ *http.Request, account string) {
	h.mu.Lock()
	devices := make([]device, 0, len(h.accounts[account]))
	for _, c := range h.accounts[account] {
		if c.ctx.Err() == nil {
			devices = append(devices, c.device)
		}
	}
	h.mu.Unlock()
	sort.Slice(devices, func(i, j int) bool {
		if devices[i].Name == devices[j].Name {
			return devices[i].ID < devices[j].ID
		}
		return devices[i].Name < devices[j].Name
	})
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"devices": devices})
}

func eventFrame(fields map[string]any) []byte {
	payload, _ := json.Marshal(fields)
	return append(append([]byte("data: "), payload...), '\n', '\n')
}

func streamHeaders(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store, no-transform")
	w.Header().Set("X-Accel-Buffering", "no")
}

func writeFrame(w http.ResponseWriter, frame []byte) bool {
	controller := http.NewResponseController(w)
	if err := controller.SetWriteDeadline(time.Now().Add(writeTimeout)); err != nil && !errors.Is(err, http.ErrNotSupported) {
		return false
	}
	// A write deadline must not expire during the idle period between heartbeats.
	defer controller.SetWriteDeadline(time.Time{})
	n, err := w.Write(frame)
	return err == nil && n == len(frame) && controller.Flush() == nil
}

func (h *handler) events(w http.ResponseWriter, r *http.Request, account string) {
	query, err := url.ParseQuery(r.URL.RawQuery)
	names, keys := query["name"], query["clientKey"]
	if err != nil || len(keys) > 1 || (len(keys) == 1 && !clientKeyPattern.MatchString(keys[0])) {
		http.Error(w, "Invalid device key", http.StatusBadRequest)
		return
	}
	if len(names) != 1 || strings.TrimSpace(names[0]) == "" || !utf8.ValidString(names[0]) || utf8.RuneCountInString(names[0]) > 64 ||
		strings.IndexFunc(names[0], func(r rune) bool { return unicode.IsControl(r) || unicode.Is(unicode.Cf, r) }) != -1 {
		http.Error(w, "Invalid device name", http.StatusBadRequest)
		return
	}
	id, err := deviceID(account, query.Get("clientKey"))
	if err != nil {
		http.Error(w, "Device registration failed", http.StatusInternalServerError)
		return
	}
	token, err := randomID()
	if err != nil {
		http.Error(w, "Device registration failed", http.StatusInternalServerError)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), h.lifetime)
	c := &connection{
		device: device{ID: id, Name: strings.TrimSpace(names[0])},
		ctx:    ctx, cancel: cancel, token: token, send: make(chan delivery),
		observe: make(chan bool, 1), watchers: make(map[chan struct{}]struct{}),
	}
	h.mu.Lock()
	if h.accounts[account] == nil {
		h.accounts[account] = make(map[string]*connection)
	}
	if old := h.accounts[account][id]; old != nil {
		old.cancel()
		// Transfer watchers, never the previous receiver's token or state.
		c.watchers = old.watchers
		if len(c.watchers) > 0 {
			c.setObserving(true)
		}
	}
	h.accounts[account][id] = c
	h.mu.Unlock()
	defer func() {
		cancel()
		h.mu.Lock()
		defer h.mu.Unlock()
		if h.accounts[account][id] != c {
			return
		}
		for watcher := range c.watchers {
			close(watcher)
		}
		delete(h.accounts[account], id)
		if len(h.accounts[account]) == 0 {
			delete(h.accounts, account)
		}
	}()

	streamHeaders(w)
	hello := eventFrame(map[string]any{"type": "hello", "id": id, "token": token})
	if !writeFrame(w, append(hello, "retry: 750\n\n"...)) {
		return
	}
	heartbeat := time.NewTicker(h.heartbeat)
	defer heartbeat.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-heartbeat.C:
			if !writeFrame(w, []byte(": heartbeat\n\n")) {
				return
			}
		case active := <-c.observe:
			if ctx.Err() != nil || !writeFrame(w, eventFrame(map[string]any{"type": "observe", "active": active})) {
				return
			}
		case d := <-c.send:
			ok := ctx.Err() == nil && writeFrame(w, d.frame)
			d.written <- ok
			if !ok {
				return
			}
		}
	}
}

func (h *handler) validVideo(name string) bool {
	if h.root == "" || !fs.ValidPath(name) || strings.ContainsAny(name, ":\\\uFFFD") || strings.IndexFunc(name, unicode.IsControl) != -1 {
		return false
	}
	if normalized, err := media.NormalizeVideoPath(name); err != nil || normalized != name {
		return false
	}
	// Check each component, including the configured directory. The receiver
	// gets a library path only; this endpoint never opens or streams media.
	current := filepath.Clean(h.root)
	info, err := os.Lstat(current)
	for _, part := range strings.Split(name, "/") {
		if err != nil || !info.IsDir() {
			return false
		}
		current = filepath.Join(current, part)
		info, err = os.Lstat(current)
	}
	return err == nil && info.Mode().IsRegular() && info.Size() > 0
}

func decodeBody(w http.ResponseWriter, r *http.Request, limit int64, payload any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, limit)
	defer r.Body.Close()
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	return decoder.Decode(payload) == nil && decoder.Decode(new(any)) == io.EOF
}

func (h *handler) play(w http.ResponseWriter, r *http.Request, account string) {
	var command struct {
		TargetID string          `json:"targetId"`
		Path     string          `json:"path"`
		Position json.RawMessage `json:"position"`
	}
	var position float64
	if !decodeBody(w, r, 8<<10, &command) ||
		(command.Position != nil && (bytes.Equal(command.Position, []byte("null")) || json.Unmarshal(command.Position, &position) != nil || position < 0)) {
		http.Error(w, "Invalid playback request", http.StatusBadRequest)
		return
	}
	if !validID(command.TargetID) || !h.validVideo(command.Path) {
		http.Error(w, "Invalid playback request", http.StatusBadRequest)
		return
	}
	h.mu.Lock()
	target := h.accounts[account][command.TargetID]
	h.mu.Unlock()
	if target == nil || target.ctx.Err() != nil {
		http.Error(w, "Device offline", http.StatusNotFound)
		return
	}
	id, err := randomID()
	if err != nil {
		http.Error(w, "Playback request failed", http.StatusInternalServerError)
		return
	}
	frame := eventFrame(map[string]any{"type": "play", "id": id, "path": command.Path, "position": position})
	if !target.deliver(r.Context(), frame) {
		http.Error(w, "Device offline", http.StatusNotFound)
		return
	}
	w.WriteHeader(http.StatusAccepted)
}

// No queue across disconnects. A successful response means the stream writer
// flushed this command, not that a browser has started playback.
func (c *connection) deliver(ctx context.Context, frame []byte) bool {
	ctx, cancel := context.WithTimeout(ctx, 2*writeTimeout)
	defer cancel()
	d := delivery{frame: frame, written: make(chan bool, 1)}
	select {
	case c.send <- d:
	case <-c.ctx.Done():
		return false
	case <-ctx.Done():
		return false
	}
	select {
	case ok := <-d.written:
		return ok
	case <-ctx.Done():
		return false
	}
}
