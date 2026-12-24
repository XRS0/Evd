package watchparty

import (
	"crypto/rand"
	"encoding/base64"
	"errors"
	"log"
	"math"
	"os"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	ActionPlay               = "play"
	ActionPause              = "pause"
	ActionSeek               = "seek"
	ActionVideo              = "video"
	ActionChangeRate         = "change_rate"
	ActionEnded              = "ended"
	ActionChat               = "chat"
	ActionSetWaitForEveryone = "set_wait_for_everyone"
)

const (
	StatusPlaying   = "playing"
	StatusPaused    = "paused"
	StatusBuffering = "buffering"
	StatusEnded     = "ended"
)

const (
	maxChatMessages = 200
	readinessLease  = 20 * time.Second
)

const (
	ReadinessLoading   = "loading"
	ReadinessBuffering = "buffering"
	ReadinessReady     = "ready"
	ReadinessBlocked   = "blocked"
	ReadinessError     = "error"
	ReadinessAway      = "away"
)

var (
	ErrHubNotFound  = errors.New("watch hub not found")
	ErrInvalidHubID = errors.New("invalid hub id")
	ErrInvalidInput = errors.New("invalid control payload")
	ErrForbidden    = errors.New("watch hub access forbidden")
)

var watchSyncDebugEnabled = strings.EqualFold(strings.TrimSpace(os.Getenv("EVD_WATCH_SYNC_DEBUG")), "1") ||
	strings.EqualFold(strings.TrimSpace(os.Getenv("EVD_WATCH_SYNC_DEBUG")), "true")

// VersionConflictError is returned when a client command references a stale snapshot.
type VersionConflictError struct {
	ActualVersion int64
}

func (e *VersionConflictError) Error() string {
	return "expected playback state version does not match current room version"
}

// ControlInput describes a client playback command.
type ControlInput struct {
	Action          string
	VideoPath       string
	CurrentTime     float64
	Playing         *bool
	PlaybackRate    float64
	ExpectedVersion *int64
	WaitForEveryone *bool
}

// Member represents a current hub participant.
type Member struct {
	ID               string  `json:"id"`
	Username         string  `json:"username"`
	Status           string  `json:"status"`
	BufferedAheadSec float64 `json:"bufferedAheadSec"`
	LatencyMs        float64 `json:"latencyMs"`
}

// ReadinessInput describes one live subscription's current media readiness.
type ReadinessInput struct {
	ViewerID         string  `json:"viewerId"`
	VideoPath        string  `json:"videoPath"`
	MediaVersion     int64   `json:"mediaVersion"`
	Status           string  `json:"status"`
	BufferedAheadSec float64 `json:"bufferedAheadSec"`
	LatencyMs        float64 `json:"latencyMs"`
}

// RoomPlaybackState is the canonical authoritative playback snapshot for a hub.
type RoomPlaybackState struct {
	RoomID            string  `json:"roomId"`
	VideoPath         string  `json:"videoPath"`
	Status            string  `json:"status"`
	BasePositionSec   float64 `json:"basePositionSec"`
	PlaybackRate      float64 `json:"playbackRate"`
	StateVersion      int64   `json:"stateVersion"`
	ServerTimestampMs int64   `json:"serverTimestampMs"`
	ControllerUserID  string  `json:"controllerUserId,omitempty"`
}

// Snapshot contains the current shared watch hub state.
type Snapshot struct {
	ID                string            `json:"id"`
	OwnerID           string            `json:"ownerId"`
	OwnerName         string            `json:"ownerName"`
	VideoPath         string            `json:"videoPath"`
	CurrentTime       float64           `json:"currentTime"`
	Playing           bool              `json:"playing"`
	UpdatedAt         int64             `json:"updatedAt"`
	Status            string            `json:"status"`
	BasePositionSec   float64           `json:"basePositionSec"`
	PlaybackRate      float64           `json:"playbackRate"`
	StateVersion      int64             `json:"stateVersion"`
	ServerTimestampMs int64             `json:"serverTimestampMs"`
	ControllerUserID  string            `json:"controllerUserId,omitempty"`
	WaitForEveryone   bool              `json:"waitForEveryone"`
	MediaVersion      int64             `json:"mediaVersion"`
	PresenceVersion   int64             `json:"presenceVersion"`
	Playback          RoomPlaybackState `json:"playback"`
	Members           []Member          `json:"members"`
	Messages          []ChatMessage     `json:"messages"`
}

// ChatMessage stores a text entry inside a watch hub.
type ChatMessage struct {
	ID        string `json:"id"`
	UserID    string `json:"userId"`
	Username  string `json:"username"`
	Text      string `json:"text"`
	CreatedAt int64  `json:"createdAt"`
}

// Pong contains the server clock sample returned to a client.
type Pong struct {
	ServerTimestampMs       int64 `json:"serverTimestampMs"`
	EchoedClientTimestampMs int64 `json:"echoedClientTimestampMs,omitempty"`
}

// Event is emitted to subscribers via SSE.
type Event struct {
	Type            string       `json:"type"`
	Action          string       `json:"action,omitempty"`
	ActorID         string       `json:"actorId,omitempty"`
	ActorName       string       `json:"actorName,omitempty"`
	Reason          string       `json:"reason,omitempty"`
	ActualVersion   *int64       `json:"actualVersion,omitempty"`
	Chat            *ChatMessage `json:"chat,omitempty"`
	Hub             *Snapshot    `json:"hub,omitempty"`
	ViewerID        string       `json:"viewerId,omitempty"`
	HubID           string       `json:"hubId,omitempty"`
	Members         []Member     `json:"members,omitempty"`
	PresenceVersion int64        `json:"presenceVersion,omitempty"`
}

type hub struct {
	ID        string
	OwnerID   string
	OwnerName string

	Playback        RoomPlaybackState
	UpdatedAt       time.Time
	WaitForEveryone bool
	MediaVersion    int64
	PresenceVersion int64
	members         []Member
	messages        []ChatMessage
	subscribers     map[string]*viewer
}

type viewer struct {
	events           chan Event
	userID           string
	username         string
	status           string
	mediaVersion     int64
	lastReport       time.Time
	bufferedAheadSec float64
	latencyMs        float64
}

// Service stores watch hubs in memory and fan-outs room snapshots.
type Service struct {
	mu   sync.Mutex
	hubs map[string]*hub
	now  func() time.Time
}

// NewService creates a watch party service.
func NewService() *Service {
	return &Service{
		hubs: map[string]*hub{},
		now:  time.Now,
	}
}

// CreateHub creates a new watch hub with an initial canonical playback snapshot.
func (s *Service) CreateHub(ownerID, ownerName, videoPath string, currentTime float64, playing bool) (Snapshot, error) {
	ownerID = strings.TrimSpace(ownerID)
	ownerName = strings.TrimSpace(ownerName)
	videoPath = strings.TrimSpace(videoPath)
	if ownerID == "" || ownerName == "" || videoPath == "" {
		return Snapshot{}, ErrInvalidInput
	}

	hubID, err := randomID(10)
	if err != nil {
		return Snapshot{}, err
	}

	now := s.now()
	nowMs := now.UnixMilli()
	status := StatusPaused
	if playing {
		status = StatusPlaying
	}

	h := &hub{
		ID:        hubID,
		OwnerID:   ownerID,
		OwnerName: ownerName,
		Playback: RoomPlaybackState{
			RoomID:            hubID,
			VideoPath:         videoPath,
			Status:            status,
			BasePositionSec:   normalizeTime(currentTime),
			PlaybackRate:      1,
			StateVersion:      1,
			ServerTimestampMs: nowMs,
			ControllerUserID:  ownerID,
		},
		UpdatedAt:       now,
		WaitForEveryone: true,
		MediaVersion:    1,
		PresenceVersion: 1,
		members:         []Member{},
		messages:        []ChatMessage{},
		subscribers:     map[string]*viewer{},
	}

	snapshot := snapshotFromHub(h, nowMs)
	s.mu.Lock()
	s.hubs[hubID] = h
	s.mu.Unlock()

	debugLogf("created hub=%s video=%s status=%s version=%d", hubID, videoPath, snapshot.Status, snapshot.StateVersion)
	return snapshot, nil
}

// GetHub returns the current state snapshot for a hub.
func (s *Service) GetHub(hubID string) (Snapshot, error) {
	hubID = strings.TrimSpace(hubID)
	if hubID == "" {
		return Snapshot{}, ErrInvalidHubID
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	h, ok := s.hubs[hubID]
	if !ok {
		return Snapshot{}, ErrHubNotFound
	}

	now := s.now()
	s.updateReadinessLocked(h, now)
	return snapshotFromHub(h, now.UnixMilli()), nil
}

// Subscribe joins a hub and returns an event channel + cleanup callback.
func (s *Service) Subscribe(hubID, userID, username string) (<-chan Event, func(), error) {
	hubID = strings.TrimSpace(hubID)
	userID = strings.TrimSpace(userID)
	username = strings.TrimSpace(username)
	if hubID == "" || userID == "" || username == "" {
		return nil, nil, ErrInvalidInput
	}

	subID, err := randomID(12)
	if err != nil {
		return nil, nil, err
	}

	ch := make(chan Event, 32)
	var once sync.Once

	s.mu.Lock()
	h, ok := s.hubs[hubID]
	if !ok {
		s.mu.Unlock()
		close(ch)
		return nil, nil, ErrHubNotFound
	}

	now := s.now()
	oldMembers := len(h.members)
	h.subscribers[subID] = &viewer{
		events: ch, userID: userID, username: username,
		status: ReadinessLoading, mediaVersion: h.MediaVersion, lastReport: now,
	}
	playbackChanged := reconcileReadiness(h, now, true)
	membersChanged := refreshMembers(h, now)
	h.UpdatedAt = now

	snapshot := snapshotFromHub(h, now.UnixMilli())
	ch <- Event{Type: "room_state", Action: "sync", ViewerID: subID, Hub: &snapshot}
	if len(h.members) != oldMembers {
		s.broadcastLocked(h, Event{
			Type: "presence", Action: "join", ActorID: userID, ActorName: username, Hub: &snapshot,
		})
	} else {
		s.publishReadinessLocked(h, now, playbackChanged, membersChanged)
	}
	s.mu.Unlock()

	debugLogf("subscribe hub=%s user=%s members=%d version=%d", hubID, userID, len(snapshot.Members), snapshot.StateVersion)

	cleanup := func() {
		once.Do(func() {
			s.mu.Lock()
			defer s.mu.Unlock()

			current, exists := s.hubs[hubID]
			if !exists {
				close(ch)
				return
			}

			oldMembers := len(current.members)
			delete(current.subscribers, subID)
			close(ch)
			now := s.now()
			playbackChanged := reconcileReadiness(current, now, true)
			membersChanged := refreshMembers(current, now)
			if len(current.members) != oldMembers {
				current.UpdatedAt = now
				snapshot := snapshotFromHub(current, now.UnixMilli())
				s.broadcastLocked(current, Event{
					Type: "presence", Action: "leave", ActorID: userID, ActorName: username, Hub: &snapshot,
				})
			} else {
				s.publishReadinessLocked(current, now, playbackChanged, membersChanged)
			}
		})
	}

	return ch, cleanup, nil
}

// Control validates and applies a playback command, then broadcasts a new canonical snapshot.
func (s *Service) Control(hubID, userID, username string, input ControlInput) (Event, error) {
	hubID = strings.TrimSpace(hubID)
	userID = strings.TrimSpace(userID)
	username = strings.TrimSpace(username)
	if hubID == "" || userID == "" || username == "" {
		return Event{}, ErrInvalidInput
	}

	action := strings.ToLower(strings.TrimSpace(input.Action))
	if action == "" {
		return Event{}, ErrInvalidInput
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	h, ok := s.hubs[hubID]
	if !ok {
		return Event{}, ErrHubNotFound
	}

	if action == ActionSetWaitForEveryone && userID != h.OwnerID {
		return Event{}, ErrForbidden
	}

	if input.ExpectedVersion != nil && *input.ExpectedVersion != h.Playback.StateVersion {
		debugLogf("reject hub=%s action=%s user=%s expected=%d actual=%d", hubID, action, userID, *input.ExpectedVersion, h.Playback.StateVersion)
		return Event{}, &VersionConflictError{ActualVersion: h.Playback.StateVersion}
	}

	now := s.now()
	nowMs := now.UnixMilli()
	debugLogf(
		"command hub=%s action=%s user=%s version=%d status=%s base=%.3f rate=%.3f current=%.3f",
		hubID,
		action,
		userID,
		h.Playback.StateVersion,
		h.Playback.Status,
		h.Playback.BasePositionSec,
		h.Playback.PlaybackRate,
		input.CurrentTime,
	)

	previous := h.Playback
	changed := false
	mediaChanged := false
	if action == ActionSetWaitForEveryone {
		if input.WaitForEveryone == nil {
			return Event{}, ErrInvalidInput
		}
		changed = h.WaitForEveryone != *input.WaitForEveryone
		h.WaitForEveryone = *input.WaitForEveryone
	} else {
		nextPlayback, playbackChanged, err := reducePlaybackCommand(previous, input, nowMs, userID)
		if err != nil {
			return Event{}, err
		}
		changed = playbackChanged
		mediaChanged = action == ActionSeek || action == ActionVideo ||
			(action == ActionPlay && previous.Status == StatusEnded)
		if mediaChanged {
			h.MediaVersion++
			changed = true
		}
		h.Playback = nextPlayback
	}
	// A command and its immediate waiting decision are one canonical transition.
	// A play from a fixed paused target needs no new media generation.
	if reconcileReadiness(h, now, previous.Status == StatusPlaying && !mediaChanged) {
		changed = true
	}
	membersChanged := refreshMembers(h, now)
	if changed {
		h.Playback.StateVersion = previous.StateVersion + 1
		h.Playback.ControllerUserID = userID
		if h.Playback.ServerTimestampMs != nowMs {
			h.Playback.BasePositionSec = materializePosition(h.Playback, nowMs)
			h.Playback.ServerTimestampMs = nowMs
		}
		h.UpdatedAt = now
	}

	snapshot := snapshotFromHub(h, nowMs)
	event := Event{
		Type: "room_state", Action: action, ActorID: userID, ActorName: username, Hub: &snapshot,
	}
	if changed {
		s.broadcastLocked(h, event)
	} else {
		s.publishReadinessLocked(h, now, false, membersChanged)
	}

	debugLogf(
		"snapshot hub=%s version=%d status=%s base=%.3f rate=%.3f ts=%d",
		hubID,
		event.Hub.StateVersion,
		event.Hub.Status,
		event.Hub.BasePositionSec,
		event.Hub.PlaybackRate,
		event.Hub.ServerTimestampMs,
	)

	return event, nil
}

// Chat appends a chat message and broadcasts it.
func (s *Service) Chat(hubID, userID, username, text string) (Event, error) {
	hubID = strings.TrimSpace(hubID)
	userID = strings.TrimSpace(userID)
	username = strings.TrimSpace(username)
	text = strings.TrimSpace(text)
	if hubID == "" || userID == "" || username == "" || text == "" {
		return Event{}, ErrInvalidInput
	}
	if len(text) > 600 {
		return Event{}, ErrInvalidInput
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	h, ok := s.hubs[hubID]
	if !ok {
		return Event{}, ErrHubNotFound
	}

	messageID, err := randomID(14)
	if err != nil {
		return Event{}, err
	}

	now := s.now()
	nowMs := now.UnixMilli()
	message := ChatMessage{
		ID:        messageID,
		UserID:    userID,
		Username:  username,
		Text:      text,
		CreatedAt: nowMs,
	}

	h.messages = append(h.messages, message)
	if len(h.messages) > maxChatMessages {
		h.messages = append([]ChatMessage(nil), h.messages[len(h.messages)-maxChatMessages:]...)
	}
	h.UpdatedAt = now
	snapshot := snapshotFromHub(h, nowMs)

	event := Event{
		Type:      "chat",
		Action:    ActionChat,
		ActorID:   userID,
		ActorName: username,
		Chat:      &message,
		Hub:       &snapshot,
	}
	s.broadcastLocked(h, event)

	return event, nil
}

// Readiness updates only the authenticated caller's live subscription.
func (s *Service) Readiness(hubID, userID string, input ReadinessInput) error {
	if strings.TrimSpace(hubID) == "" || strings.TrimSpace(userID) == "" ||
		!validViewerID(input.ViewerID) || strings.TrimSpace(input.VideoPath) == "" ||
		input.MediaVersion < 1 || !validReadinessStatus(input.Status) ||
		!isFiniteTime(input.BufferedAheadSec) || input.BufferedAheadSec < 0 || input.BufferedAheadSec > 86400 ||
		!isFiniteTime(input.LatencyMs) || input.LatencyMs < 0 || input.LatencyMs > 60000 {
		return ErrInvalidInput
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	h, ok := s.hubs[hubID]
	if !ok {
		return ErrHubNotFound
	}
	subscriber, ok := h.subscribers[input.ViewerID]
	if !ok || subscriber.userID != userID {
		return ErrForbidden
	}
	if input.VideoPath != h.Playback.VideoPath || input.MediaVersion != h.MediaVersion {
		return nil
	}

	now := s.now()
	subscriber.status = input.Status
	subscriber.mediaVersion = input.MediaVersion
	subscriber.lastReport = now
	subscriber.bufferedAheadSec = math.Round(input.BufferedAheadSec*10) / 10
	subscriber.latencyMs = math.Round(input.LatencyMs)
	s.updateReadinessLocked(h, now)
	return nil
}

// SweepReadiness releases expired blockers without using clock pings as leases.
func (s *Service) SweepReadiness(hubID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if h, ok := s.hubs[hubID]; ok {
		s.updateReadinessLocked(h, s.now())
	}
}

func (s *Service) updateReadinessLocked(h *hub, now time.Time) {
	playbackChanged := reconcileReadiness(h, now, true)
	membersChanged := refreshMembers(h, now)
	s.publishReadinessLocked(h, now, playbackChanged, membersChanged)
}

func (s *Service) publishReadinessLocked(h *hub, now time.Time, playbackChanged, membersChanged bool) {
	if playbackChanged {
		snapshot := snapshotFromHub(h, now.UnixMilli())
		s.broadcastLocked(h, Event{Type: "room_state", Action: h.Playback.Status, Hub: &snapshot})
	} else if membersChanged {
		s.broadcastLocked(h, Event{
			Type: "readiness", HubID: h.ID, Members: append([]Member{}, h.members...),
			PresenceVersion: h.PresenceVersion,
		})
	}
}

// Buffering itself records playback intent; pause/ended remove that intent.
// Only a newly frozen advancing target invalidates the current preparation.
func reconcileReadiness(h *hub, now time.Time, invalidateOnBuffer bool) bool {
	blocked := false
	if h.WaitForEveryone {
		for _, subscriber := range h.subscribers {
			status := viewerStatus(subscriber, h.MediaVersion, now)
			if status != ReadinessAway && status != ReadinessReady {
				blocked = true
				break
			}
		}
	}
	switch {
	case h.Playback.Status == StatusPlaying && blocked:
		h.Playback.BasePositionSec = materializePosition(h.Playback, now.UnixMilli())
		h.Playback.Status = StatusBuffering
		if invalidateOnBuffer {
			h.MediaVersion++
		}
	case h.Playback.Status == StatusBuffering && !blocked:
		h.Playback.Status = StatusPlaying
	default:
		return false
	}
	h.Playback.ServerTimestampMs = now.UnixMilli()
	h.Playback.StateVersion++
	h.UpdatedAt = now
	return true
}

func viewerStatus(subscriber *viewer, mediaVersion int64, now time.Time) string {
	if now.Sub(subscriber.lastReport) >= readinessLease {
		return ReadinessAway
	}
	if subscriber.mediaVersion != mediaVersion {
		return ReadinessLoading
	}
	return subscriber.status
}

func refreshMembers(h *hub, now time.Time) bool {
	byUser := make(map[string]Member, len(h.members))
	for _, subscriber := range h.subscribers {
		status := viewerStatus(subscriber, h.MediaVersion, now)
		candidate := Member{ID: subscriber.userID, Username: subscriber.username, Status: status}
		if status != ReadinessAway {
			candidate.LatencyMs = subscriber.latencyMs
			if subscriber.mediaVersion == h.MediaVersion {
				candidate.BufferedAheadSec = subscriber.bufferedAheadSec
			}
		}
		member, exists := byUser[subscriber.userID]
		if !exists {
			byUser[subscriber.userID] = candidate
			continue
		}
		// Ignore expired tabs while any tab for this user has a fresh lease.
		if member.Status == ReadinessAway {
			member = candidate
		} else if candidate.Status != ReadinessAway {
			if readinessRank(candidate.Status) > readinessRank(member.Status) {
				member.Status = candidate.Status
			}
			member.BufferedAheadSec = math.Min(member.BufferedAheadSec, candidate.BufferedAheadSec)
			member.LatencyMs = math.Max(member.LatencyMs, candidate.LatencyMs)
		}
		if candidate.Username < member.Username {
			member.Username = candidate.Username
		}
		byUser[subscriber.userID] = member
	}
	members := make([]Member, 0, len(byUser))
	for _, member := range byUser {
		members = append(members, member)
	}
	sort.Slice(members, func(i, j int) bool { return members[i].ID < members[j].ID })
	changed := len(members) != len(h.members)
	if !changed {
		for i := range members {
			if members[i] != h.members[i] {
				changed = true
				break
			}
		}
	}
	if changed {
		h.members = members
		h.PresenceVersion++
	}
	return changed
}

func readinessRank(status string) int {
	switch status {
	case ReadinessError:
		return 5
	case ReadinessBlocked:
		return 4
	case ReadinessBuffering:
		return 3
	case ReadinessLoading:
		return 2
	case ReadinessReady:
		return 1
	default:
		return 0
	}
}

func validReadinessStatus(status string) bool {
	return readinessRank(status) > 0
}

func validViewerID(id string) bool {
	if len(id) != 12 {
		return false
	}
	for _, char := range id {
		if (char < 'a' || char > 'z') && (char < '0' || char > '9') && char != '_' && char != '-' {
			return false
		}
	}
	return true
}

// Ping returns a lightweight server clock sample for client-side offset estimation.
func (s *Service) Ping(clientTimestampMs int64) Pong {
	nowMs := s.now().UnixMilli()
	return Pong{
		ServerTimestampMs:       nowMs,
		EchoedClientTimestampMs: clientTimestampMs,
	}
}

func (s *Service) broadcastLocked(h *hub, event Event) {
	recovery := event.Hub
	for viewerID, subscriber := range h.subscribers {
		select {
		case subscriber.events <- event:
		default:
			// A lean update may evict the only pending playback/chat snapshot.
			// Recover all state and this subscription's identity, even when the
			// initial room_state has not yet reached the stream consumer.
			if recovery == nil {
				snapshot := snapshotFromHub(h, s.now().UnixMilli())
				recovery = &snapshot
			}
			select {
			case <-subscriber.events:
			default:
			}
			subscriber.events <- Event{
				Type: "room_state", Action: "sync", Hub: recovery, ViewerID: viewerID,
			}
		}
	}
}

func snapshotFromHub(h *hub, nowMs int64) Snapshot {
	messages := make([]ChatMessage, len(h.messages))
	copy(messages, h.messages)

	playback := h.Playback
	currentTime := materializePosition(playback, nowMs)

	return Snapshot{
		ID:                h.ID,
		OwnerID:           h.OwnerID,
		OwnerName:         h.OwnerName,
		VideoPath:         playback.VideoPath,
		CurrentTime:       currentTime,
		Playing:           playback.Status == StatusPlaying,
		UpdatedAt:         maxInt64(h.UpdatedAt.UnixMilli(), playback.ServerTimestampMs),
		Status:            playback.Status,
		BasePositionSec:   playback.BasePositionSec,
		PlaybackRate:      playback.PlaybackRate,
		StateVersion:      playback.StateVersion,
		ServerTimestampMs: playback.ServerTimestampMs,
		ControllerUserID:  playback.ControllerUserID,
		WaitForEveryone:   h.WaitForEveryone,
		MediaVersion:      h.MediaVersion,
		PresenceVersion:   h.PresenceVersion,
		Playback:          playback,
		Members:           append([]Member{}, h.members...),
		Messages:          messages,
	}
}

func materializePosition(state RoomPlaybackState, nowMs int64) float64 {
	base := normalizeTime(state.BasePositionSec)
	if state.Status != StatusPlaying {
		return base
	}

	rate := normalizePlaybackRate(state.PlaybackRate)
	elapsedMs := nowMs - state.ServerTimestampMs
	if elapsedMs <= 0 {
		return base
	}

	return normalizeTime(base + (float64(elapsedMs)/1000)*rate)
}

func reducePlaybackCommand(prev RoomPlaybackState, command ControlInput, nowMs int64, controllerUserID string) (RoomPlaybackState, bool, error) {
	action := strings.ToLower(strings.TrimSpace(command.Action))
	if action == "" {
		return RoomPlaybackState{}, false, ErrInvalidInput
	}

	next := prev
	materializedPosition := materializePosition(prev, nowMs)
	currentRate := normalizePlaybackRate(prev.PlaybackRate)
	changed := false

	switch action {
	case ActionPlay:
		if prev.Status != StatusPlaying && prev.Status != StatusBuffering {
			next.Status = StatusPlaying
			next.BasePositionSec = materializedPosition
			if prev.Status == StatusEnded {
				next.BasePositionSec = 0
			}
			changed = true
		}
	case ActionPause:
		if prev.Status != StatusPaused || math.Abs(prev.BasePositionSec-materializedPosition) > 0.001 {
			next.Status = StatusPaused
			next.BasePositionSec = materializedPosition
			changed = true
		}
	case ActionEnded:
		if !isFiniteTime(command.CurrentTime) || command.CurrentTime < 0 {
			return RoomPlaybackState{}, false, ErrInvalidInput
		}
		if prev.Status != StatusEnded {
			next.Status = StatusEnded
			next.BasePositionSec = math.Min(materializedPosition, command.CurrentTime)
			changed = true
		}
	case ActionSeek:
		if !isFiniteTime(command.CurrentTime) {
			return RoomPlaybackState{}, false, ErrInvalidInput
		}
		target := normalizeTime(command.CurrentTime)
		if math.Abs(target-materializedPosition) > 0.001 {
			next.BasePositionSec = target
			if prev.Status == StatusEnded && target < materializedPosition {
				next.Status = StatusPaused
			}
			changed = true
		}
	case ActionChangeRate:
		if !isFiniteTime(command.PlaybackRate) || command.PlaybackRate <= 0 {
			return RoomPlaybackState{}, false, ErrInvalidInput
		}
		nextRate := normalizePlaybackRate(command.PlaybackRate)
		if math.Abs(nextRate-currentRate) > 0.0001 {
			next.BasePositionSec = materializedPosition
			next.PlaybackRate = nextRate
			changed = true
		}
	case ActionVideo:
		videoPath := strings.TrimSpace(command.VideoPath)
		if videoPath == "" {
			return RoomPlaybackState{}, false, ErrInvalidInput
		}
		targetStatus := StatusPaused
		if command.Playing != nil && *command.Playing {
			targetStatus = StatusPlaying
		}
		targetBase := 0.0
		if isFiniteTime(command.CurrentTime) {
			targetBase = normalizeTime(command.CurrentTime)
		}
		next.RoomID = prev.RoomID
		next.VideoPath = videoPath
		next.Status = targetStatus
		next.BasePositionSec = targetBase
		next.PlaybackRate = 1
		changed = prev.VideoPath != videoPath ||
			prev.Status != targetStatus ||
			math.Abs(materializedPosition-targetBase) > 0.001 ||
			math.Abs(currentRate-1) > 0.0001
	default:
		return RoomPlaybackState{}, false, ErrInvalidInput
	}

	if !changed {
		return prev, false, nil
	}

	next.RoomID = prev.RoomID
	next.ControllerUserID = controllerUserID
	next.ServerTimestampMs = nowMs
	next.StateVersion = prev.StateVersion + 1
	if next.PlaybackRate == 0 {
		next.PlaybackRate = currentRate
	}
	return next, true, nil
}

func randomID(size int) (string, error) {
	randomBytes := make([]byte, size)
	if _, err := rand.Read(randomBytes); err != nil {
		return "", err
	}
	token := base64.RawURLEncoding.EncodeToString(randomBytes)
	if len(token) > size {
		token = token[:size]
	}
	return strings.ToLower(token), nil
}

func isFiniteTime(value float64) bool {
	return !math.IsNaN(value) && !math.IsInf(value, 0)
}

func normalizeTime(value float64) float64 {
	if !isFiniteTime(value) || value < 0 {
		return 0
	}
	return value
}

func normalizePlaybackRate(value float64) float64 {
	if !isFiniteTime(value) || value <= 0 {
		return 1
	}
	return value
}

func debugLogf(format string, args ...interface{}) {
	if !watchSyncDebugEnabled {
		return
	}
	log.Printf("[watch-sync] "+format, args...)
}

func maxInt64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}
