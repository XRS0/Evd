package devicehttp

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"math"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

var (
	clientKeyPattern = regexp.MustCompile("^[0-9a-f]{32}$")
	mediaIDPattern   = regexp.MustCompile("(?i)^([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$")
)

const maxSeconds = 365 * 24 * 60 * 60

// Pointers distinguish required numeric/boolean values from zero and false.
// No media URL, local path or receiver token is relayed to the remote.
type playerState struct {
	MediaID      string   `json:"mediaId"`
	Title        string   `json:"title"`
	Status       string   `json:"status"`
	TrackStatus  string   `json:"trackStatus,omitempty"`
	Position     *float64 `json:"position"`
	Duration     *float64 `json:"duration"`
	Volume       *float64 `json:"volume"`
	Muted        *bool    `json:"muted"`
	AudioIndex   *int     `json:"audioIndex"`
	AudioTracks  []choice `json:"audioTracks"`
	EpisodeIndex *int     `json:"episodeIndex"`
	Episodes     []choice `json:"episodes"`
}

type choice struct {
	Index *int   `json:"index"`
	Label string `json:"label"`
}

func validText(text string, limit int) bool {
	return strings.TrimSpace(text) != "" && utf8.RuneCountInString(text) <= limit &&
		!strings.ContainsRune(text, utf8.RuneError) && strings.IndexFunc(text, unicode.IsControl) == -1
}

func validChoices(choices []choice, index *int, limit int) bool {
	if choices == nil || len(choices) > limit {
		return false
	}
	seen := make(map[int]bool, len(choices))
	for _, item := range choices {
		if item.Index == nil || *item.Index < 0 || *item.Index > 1_000_000 || seen[*item.Index] || !validText(item.Label, 256) {
			return false
		}
		seen[*item.Index] = true
	}
	return index == nil || seen[*index]
}

func (s *playerState) valid() bool {
	if s.Position == nil || *s.Position < 0 || *s.Position > maxSeconds || s.Duration == nil || *s.Duration < 0 || *s.Duration > maxSeconds ||
		s.Volume == nil || *s.Volume < 0 || *s.Volume > 1 || s.Muted == nil ||
		!validChoices(s.AudioTracks, s.AudioIndex, 128) || !validChoices(s.Episodes, s.EpisodeIndex, 512) {
		return false
	}
	switch s.Status {
	case "idle":
		return s.MediaID == "" && s.Title == "" && s.TrackStatus == "" && *s.Position == 0 && *s.Duration == 0 && len(s.AudioTracks) == 0 && len(s.Episodes) == 0
	case "loading", "playing", "paused", "blocked", "ended", "error":
		return mediaIDPattern.MatchString(s.MediaID) && validText(s.Title, 512) &&
			(s.TrackStatus == "" || s.TrackStatus == "preparing" || s.TrackStatus == "failed")
	default:
		return false
	}
}

// Called under handler.mu. A rapid handoff can replace a pending stop with a
// fresh start, which prompts a new report even when playback is paused.
func (c *connection) setObserving(active bool) {
	select {
	case <-c.observe:
	default:
	}
	c.observe <- active
}

func (h *handler) watch(w http.ResponseWriter, r *http.Request, account string) {
	ids := r.URL.Query()["targetId"]
	if len(ids) != 1 || !validID(ids[0]) {
		http.Error(w, "Invalid device ID", http.StatusBadRequest)
		return
	}
	id := ids[0]
	streamHeaders(w)
	updates := make(chan struct{}, 1)
	h.mu.Lock()
	c := h.accounts[account][id]
	if c == nil || c.ctx.Err() != nil {
		h.mu.Unlock()
		writeFrame(w, eventFrame(map[string]any{"type": "offline"}))
		return
	}
	c.watchers[updates] = struct{}{}
	if len(c.watchers) == 1 {
		c.setObserving(true)
	}
	initial := c.frame
	h.mu.Unlock()
	defer func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		// The same clientKey may already have handed off to a new stream.
		current := h.accounts[account][id]
		if current == nil {
			return
		}
		if _, ok := current.watchers[updates]; !ok {
			return
		}
		delete(current.watchers, updates)
		if len(current.watchers) == 0 {
			current.state, current.frame = nil, nil
			current.setObserving(false)
		}
	}()
	if initial == nil {
		// Open the SSE response without inventing state for a legacy receiver.
		initial = []byte(": connected\n\n")
	}
	if !writeFrame(w, initial) {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), h.lifetime)
	defer cancel()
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
		case _, open := <-updates:
			h.mu.Lock()
			current := h.accounts[account][id]
			var frame []byte
			if open && current != nil {
				_, open = current.watchers[updates]
				frame = current.frame
			} else {
				open = false
			}
			h.mu.Unlock()
			if !open {
				writeFrame(w, eventFrame(map[string]any{"type": "offline"}))
				return
			}
			if frame != nil && !writeFrame(w, frame) {
				return
			}
		}
	}
}

func (h *handler) state(w http.ResponseWriter, r *http.Request, account string) {
	var request struct {
		TargetID string      `json:"targetId"`
		Token    string      `json:"token"`
		State    playerState `json:"state"`
	}
	if !decodeBody(w, r, 256<<10, &request) || !validID(request.TargetID) || !request.State.valid() {
		http.Error(w, "Invalid playback state", http.StatusBadRequest)
		return
	}
	frame := eventFrame(map[string]any{"type": "state", "state": request.State})
	h.mu.Lock()
	c := h.accounts[account][request.TargetID]
	if c == nil || c.ctx.Err() != nil {
		h.mu.Unlock()
		http.Error(w, "Device offline", http.StatusNotFound)
		return
	}
	if subtle.ConstantTimeCompare([]byte(c.token), []byte(request.Token)) != 1 {
		h.mu.Unlock()
		http.Error(w, "Invalid connection token", http.StatusForbidden)
		return
	}
	// A report already in flight when the last watcher left is obsolete.
	if len(c.watchers) != 0 {
		c.state, c.frame = &request.State, frame
		for watcher := range c.watchers {
			// A slow phone only needs the latest frame.
			select {
			case watcher <- struct{}{}:
			default:
			}
		}
	}
	h.mu.Unlock()
	w.WriteHeader(http.StatusNoContent)
}

func (s *playerState) allows(action string, value json.RawMessage) bool {
	if action == "play" || action == "pause" {
		return value == nil
	}
	var number float64
	if bytes.Equal(value, []byte("null")) || json.Unmarshal(value, &number) != nil || number < 0 {
		return false
	}
	switch action {
	case "seek":
		return *s.Duration > 0 && number <= *s.Duration
	case "volume":
		return number <= 1
	case "mute":
		return number == 0 || number == 1
	case "audio", "episode":
		if number > 1_000_000 || math.Trunc(number) != number {
			return false
		}
		choices := s.AudioTracks
		if action == "episode" {
			choices = s.Episodes
		}
		return slices.ContainsFunc(choices, func(item choice) bool { return *item.Index == int(number) })
	default:
		return false
	}
}

func (h *handler) control(w http.ResponseWriter, r *http.Request, account string) {
	var command struct {
		TargetID string          `json:"targetId"`
		MediaID  string          `json:"mediaId"`
		Action   string          `json:"action"`
		Value    json.RawMessage `json:"value"`
	}
	if !decodeBody(w, r, 4<<10, &command) || !validID(command.TargetID) || !mediaIDPattern.MatchString(command.MediaID) {
		http.Error(w, "Invalid control request", http.StatusBadRequest)
		return
	}
	h.mu.Lock()
	target := h.accounts[account][command.TargetID]
	if target == nil || target.ctx.Err() != nil {
		h.mu.Unlock()
		http.Error(w, "Device offline", http.StatusNotFound)
		return
	}
	state := target.state
	h.mu.Unlock()
	if state == nil || command.MediaID != state.MediaID {
		http.Error(w, "Playback changed", http.StatusConflict)
		return
	}
	if !state.allows(command.Action, command.Value) {
		http.Error(w, "Invalid control action or value", http.StatusBadRequest)
		return
	}
	fields := map[string]any{"type": "control", "mediaId": command.MediaID, "action": command.Action}
	if command.Value != nil {
		fields["value"] = command.Value
	}
	if !target.deliver(r.Context(), eventFrame(fields)) {
		http.Error(w, "Device offline", http.StatusNotFound)
		return
	}
	w.WriteHeader(http.StatusAccepted)
}
