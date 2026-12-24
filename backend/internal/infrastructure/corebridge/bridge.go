// Package corebridge adds durable room control policy without replacing the
// running core's authentication sessions, watch rooms, or media jobs.
package corebridge

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	authTimeout      = 5 * time.Second
	requestTimeout   = 45 * time.Second
	maxSnapshotBytes = 8 << 20
	maxControlBytes  = 1 << 20
)

type authenticatedUser struct {
	ID string `json:"id"`
}

type userContextKey struct{}

// Bridge forwards requests to one trusted, already-running core. Its policy
// file must be on writable persistent storage owned by this product process.
// A policy file must not be shared by multiple writer processes.
type Bridge struct {
	baseURL     *url.URL
	client      *http.Client
	proxy       *httputil.ReverseProxy
	policies    *policyStore
	admissionMu sync.Mutex
	roomGates   map[string]*roomAdmission
}

type roomAdmission struct {
	token chan struct{}
	users int
}

// New validates the trusted upstream and loads the durable room policy file.
// It does not create, restore, or replace any core sessions or rooms.
func New(baseURL string, policyFile string) (*Bridge, error) {
	target, err := url.Parse(strings.TrimSpace(baseURL))
	if err != nil || target == nil || (target.Scheme != "http" && target.Scheme != "https") ||
		target.Host == "" || target.User != nil || target.RawQuery != "" || target.Fragment != "" || target.Opaque != "" {
		return nil, errors.New("corebridge: core URL must be an absolute HTTP(S) URL without credentials, query, or fragment")
	}
	policies, err := openPolicyStore(policyFile)
	if err != nil {
		return nil, err
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil // The configured core, never an environment-selected proxy, owns sessions.
	transport.DialContext = (&net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}).DialContext
	transport.ResponseHeaderTimeout = 10 * time.Second
	b := &Bridge{
		baseURL:  target,
		client:   &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }},
		policies: policies,
	}
	b.proxy = &httputil.ReverseProxy{
		Rewrite: func(p *httputil.ProxyRequest) {
			p.SetURL(target)
			// Preserve the browser origin (including the LAN port) for the
			// settings handler. SetURL still controls the network destination.
			if p.In.URL.Path == "/api/settings/youtube-proxy" || p.In.URL.Path == "/api/settings/youtube-proxy/check" {
				p.Out.Host = p.In.Host
			}
			stripIdentityHeaders(p.Out.Header)
		},
		Transport:      transport,
		FlushInterval:  -1,
		ModifyResponse: b.decorateResponse,
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			writeUpstreamError(w, r.Context(), err)
		},
	}
	return b, nil
}

// Handler proxies ordinary core APIs unchanged, decorating watch snapshots and
// enforcing product room policy on every room, including pre-existing rooms.
func (b *Bridge) Handler() http.Handler {
	control := b.RequireAuth(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		roomID, _, _ := watchRoute(r.URL.Path)
		b.serveControl(w, r, roomID)
	}))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		roomID, operation, watch := watchRoute(r.URL.Path)
		if watch && roomID != "" && operation == "events" && r.Method == http.MethodGet {
			b.serveEvents(w, r, roomID)
			return
		}
		if !isStreamingPath(r.URL.Path) {
			ctx, cancel := context.WithTimeout(r.Context(), requestTimeout)
			defer cancel()
			r = r.WithContext(ctx)
		}
		if watch && roomID != "" && operation == "control" && r.Method == http.MethodPost {
			control.ServeHTTP(w, r)
			return
		}
		b.proxy.ServeHTTP(w, r)
	})
}

// RequireAuth checks the real core session on every request. Neither identity
// headers nor a previously successful authentication authorize later requests.
// Core-compatible bearer credentials remain valid alongside evd_session cookies.
func (b *Bridge) RequireAuth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !hasCredentials(r) {
			http.Error(w, "Unauthorized", http.StatusUnauthorized)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), authTimeout)
		defer cancel()
		response, err := b.client.Do(b.upstreamRequest(ctx, r, http.MethodGet, "/api/auth/me"))
		if err != nil {
			writeUpstreamError(w, ctx, err)
			return
		}
		defer response.Body.Close()
		if response.StatusCode == http.StatusUnauthorized || response.StatusCode == http.StatusForbidden {
			http.Error(w, "Unauthorized", http.StatusUnauthorized)
			return
		}
		if response.StatusCode != http.StatusOK {
			http.Error(w, "Core authentication unavailable", http.StatusBadGateway)
			return
		}
		var payload struct {
			User authenticatedUser `json:"user"`
		}
		if err := json.NewDecoder(io.LimitReader(response.Body, maxControlBytes)).Decode(&payload); err != nil || payload.User.ID == "" {
			http.Error(w, "Invalid core authentication response", http.StatusBadGateway)
			return
		}
		_ = response.Body.Close()
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), userContextKey{}, payload.User)))
	})
}

func hasCredentials(r *http.Request) bool {
	if cookie, err := r.Cookie("evd_session"); err == nil && strings.TrimSpace(cookie.Value) != "" {
		return true
	}
	value := strings.TrimSpace(r.Header.Get("Authorization"))
	return len(value) > 7 && strings.EqualFold(value[:7], "bearer ") && strings.TrimSpace(value[7:]) != ""
}

func stripIdentityHeaders(header http.Header) {
	for name := range header {
		lower := strings.ToLower(name)
		if strings.HasPrefix(lower, "x-user-") || strings.HasPrefix(lower, "x-auth-") ||
			strings.HasPrefix(lower, "x-authenticated-") || strings.HasPrefix(lower, "x-evd-") ||
			lower == "x-remote-user" || lower == "remote-user" || lower == "x-forwarded-user" {
			delete(header, name)
		}
	}
}

func (b *Bridge) upstreamRequest(ctx context.Context, source *http.Request, method, path string) *http.Request {
	target := *b.baseURL
	target.Path = strings.TrimRight(target.Path, "/") + path
	target.RawPath, target.RawQuery = "", ""
	request := &http.Request{Method: method, URL: &target, Header: make(http.Header), Host: target.Host}
	request = request.WithContext(ctx)
	// Only credentials, never a caller-provided identity, reach internal reads.
	for _, name := range []string{"Cookie", "Authorization", "Last-Event-ID"} {
		request.Header[name] = append([]string(nil), source.Header.Values(name)...)
	}
	request.Header.Set("Accept", "application/json")
	return request
}

func isStreamingPath(path string) bool {
	if path == "/api/upload" || path == "/api/torrent/upload" {
		return true
	}
	for _, prefix := range []string{"/api/stream/", "/api/stream-mp4/", "/api/play/", "/hls/"} {
		if strings.HasPrefix(path, prefix) {
			return true
		}
	}
	return false
}

func watchRoute(path string) (roomID, operation string, ok bool) {
	if path == "/api/watch-hubs" {
		return "", "", true
	}
	if !strings.HasPrefix(path, "/api/watch-hubs/") {
		return "", "", false
	}
	parts := strings.Split(strings.TrimPrefix(path, "/api/watch-hubs/"), "/")
	if len(parts) == 1 && parts[0] != "" {
		return parts[0], "", true
	}
	if len(parts) == 2 && parts[0] != "" && parts[1] != "" {
		return parts[0], parts[1], true
	}
	return "", "", false
}

func (b *Bridge) roomGate(roomID string) *roomAdmission {
	b.admissionMu.Lock()
	defer b.admissionMu.Unlock()
	if b.roomGates == nil {
		b.roomGates = make(map[string]*roomAdmission)
	}
	gate := b.roomGates[roomID]
	if gate == nil {
		gate = &roomAdmission{token: make(chan struct{}, 1)}
		b.roomGates[roomID] = gate
	}
	gate.users++
	return gate
}

func (b *Bridge) releaseRoomGate(roomID string, gate *roomAdmission) {
	b.admissionMu.Lock()
	defer b.admissionMu.Unlock()
	gate.users--
	if gate.users == 0 {
		delete(b.roomGates, roomID)
	}
}

func (b *Bridge) serveControl(w http.ResponseWriter, r *http.Request, roomID string) {
	if deadline, ok := r.Context().Deadline(); ok {
		controller := http.NewResponseController(w)
		_ = controller.SetReadDeadline(deadline)
		defer controller.SetReadDeadline(time.Time{})
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxControlBytes+1))
	_ = r.Body.Close()
	if err != nil || len(body) > maxControlBytes {
		http.Error(w, "Invalid control payload", http.StatusBadRequest)
		return
	}
	var command struct {
		Action string `json:"action"`
	}
	if err := json.Unmarshal(body, &command); err != nil {
		http.Error(w, "Invalid control payload", http.StatusBadRequest)
		return
	}
	action := strings.ToLower(strings.TrimSpace(command.Action))
	gate := b.roomGate(roomID)
	defer b.releaseRoomGate(roomID, gate)
	select {
	case gate.token <- struct{}{}:
		defer func() { <-gate.token }()
	case <-r.Context().Done():
		writeUpstreamError(w, r.Context(), r.Context().Err())
		return
	}
	user := r.Context().Value(userContextKey{}).(authenticatedUser)
	if action == "set_control_mode" {
		b.setControlMode(w, r, roomID, user, body)
		return
	}
	policy := b.policies.get(roomID)
	shared := action == "play" || action == "pause" || action == "seek" || action == "ended" || action == "change_rate" || action == "video"
	if (policy.ControlMode == "host" && shared) || action == "set_wait_for_everyone" {
		hub, err := b.currentHub(r, roomID)
		if err != nil {
			respondReadError(w, r, err)
			return
		}
		if hubString(hub, "ownerId") != user.ID {
			http.Error(w, "Only the room owner may control shared playback", http.StatusForbidden)
			return
		}
	}
	r.Body = io.NopCloser(bytes.NewReader(body))
	r.ContentLength = int64(len(body))
	b.proxy.ServeHTTP(w, r)
}

func (b *Bridge) setControlMode(w http.ResponseWriter, r *http.Request, roomID string, user authenticatedUser, body []byte) {
	var command struct {
		Action                 string `json:"action"`
		ControlMode            string `json:"controlMode"`
		ExpectedControlVersion *int64 `json:"expectedControlVersion"`
	}
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&command); err != nil || (command.ControlMode != "everyone" && command.ControlMode != "host") ||
		command.ExpectedControlVersion == nil || *command.ExpectedControlVersion < 0 {
		http.Error(w, "Invalid control policy payload", http.StatusBadRequest)
		return
	}
	hub, err := b.currentHub(r, roomID)
	if err != nil {
		respondReadError(w, r, err)
		return
	}
	if hubString(hub, "ownerId") != user.ID {
		http.Error(w, "Only the room owner may change control policy", http.StatusForbidden)
		return
	}
	policy, err := b.policies.set(roomID, command.ControlMode, *command.ExpectedControlVersion)
	if errors.Is(err, errPolicyConflict) {
		writeJSON(w, http.StatusConflict, map[string]interface{}{
			"reason":               "expected control policy version does not match current room policy",
			"actualControlVersion": policy.ControlVersion,
		})
		return
	}
	if err != nil {
		http.Error(w, "Unable to persist room control policy", http.StatusInternalServerError)
		return
	}
	applyPolicy(hub, policy)
	writeJSON(w, http.StatusOK, map[string]interface{}{"event": map[string]interface{}{"type": "policy", "hub": hub}})
}

func (b *Bridge) currentHub(r *http.Request, roomID string) (map[string]json.RawMessage, error) {
	ctx, cancel := context.WithTimeout(r.Context(), authTimeout)
	defer cancel()
	response, err := b.client.Do(b.upstreamRequest(ctx, r, http.MethodGet, "/api/watch-hubs/"+url.PathEscape(roomID)))
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	body, err := io.ReadAll(io.LimitReader(response.Body, maxSnapshotBytes+1))
	if err != nil {
		return nil, err
	}
	if len(body) > maxSnapshotBytes {
		return nil, errors.New("core hub response exceeds limit")
	}
	if response.StatusCode != http.StatusOK {
		return nil, &coreReadError{status: response.StatusCode, body: body}
	}
	var payload struct {
		Hub map[string]json.RawMessage `json:"hub"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return nil, err
	}
	if hubString(payload.Hub, "id") != roomID || hubString(payload.Hub, "ownerId") == "" {
		return nil, errors.New("core returned an invalid hub identity")
	}
	return payload.Hub, nil
}

type coreReadError struct {
	status int
	body   []byte
}

func (e *coreReadError) Error() string { return fmt.Sprintf("core read returned HTTP %d", e.status) }

func respondReadError(w http.ResponseWriter, r *http.Request, err error) {
	var upstream *coreReadError
	if errors.As(err, &upstream) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(upstream.status)
		_, _ = w.Write(upstream.body)
		return
	}
	writeUpstreamError(w, r.Context(), err)
}

func writeUpstreamError(w http.ResponseWriter, ctx context.Context, err error) {
	status := http.StatusBadGateway
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
		status = http.StatusGatewayTimeout
	}
	http.Error(w, "Core service unavailable", status)
}

func writeJSON(w http.ResponseWriter, status int, payload interface{}) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func hubString(hub map[string]json.RawMessage, key string) string {
	var value string
	_ = json.Unmarshal(hub[key], &value)
	return value
}

func applyPolicy(hub map[string]json.RawMessage, policy roomPolicy) {
	hub["controlMode"], _ = json.Marshal(policy.ControlMode)
	hub["controlVersion"], _ = json.Marshal(policy.ControlVersion)
}

func (b *Bridge) decorateJSON(body []byte) ([]byte, bool, error) {
	var payload map[string]json.RawMessage
	if err := json.Unmarshal(body, &payload); err != nil {
		return nil, false, err
	}
	changed := false
	decorate := func(object map[string]json.RawMessage) error {
		raw, ok := object["hub"]
		if !ok || bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
			return nil
		}
		var hub map[string]json.RawMessage
		if err := json.Unmarshal(raw, &hub); err != nil {
			return err
		}
		if id := hubString(hub, "id"); id != "" {
			applyPolicy(hub, b.policies.get(id))
			object["hub"], _ = json.Marshal(hub)
			changed = true
		}
		return nil
	}
	if err := decorate(payload); err != nil {
		return nil, false, err
	}
	if raw, ok := payload["event"]; ok && !bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		var event map[string]json.RawMessage
		if err := json.Unmarshal(raw, &event); err != nil {
			return nil, false, err
		}
		if err := decorate(event); err != nil {
			return nil, false, err
		}
		if changed {
			payload["event"], _ = json.Marshal(event)
		}
	}
	if !changed {
		return body, false, nil
	}
	result, err := json.Marshal(payload)
	return result, true, err
}

func (b *Bridge) decorateResponse(response *http.Response) error {
	path := strings.TrimPrefix(response.Request.URL.Path, strings.TrimRight(b.baseURL.Path, "/"))
	_, operation, watch := watchRoute(path)
	if !watch || operation == "events" || response.StatusCode < 200 || response.StatusCode >= 300 ||
		!strings.Contains(response.Header.Get("Content-Type"), "application/json") {
		return nil
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, maxSnapshotBytes+1))
	_ = response.Body.Close()
	if err != nil {
		return err
	}
	if len(body) > maxSnapshotBytes {
		return errors.New("core hub response exceeds limit")
	}
	body, changed, err := b.decorateJSON(body)
	if err != nil {
		return err
	}
	response.Body = io.NopCloser(bytes.NewReader(body))
	response.ContentLength = int64(len(body))
	response.Header.Set("Content-Length", fmt.Sprint(len(body)))
	if changed {
		response.Header.Del("ETag")
		response.Header.Del("Content-MD5")
		response.Header.Set("Cache-Control", "no-store")
	}
	return nil
}
