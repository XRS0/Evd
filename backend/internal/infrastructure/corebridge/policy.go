package corebridge

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

var errPolicyConflict = errors.New("stale control policy revision")

type roomPolicy struct {
	ControlMode    string `json:"controlMode"`
	ControlVersion int64  `json:"controlVersion"`
}

type policyDocument struct {
	Version int                   `json:"version"`
	Rooms   map[string]roomPolicy `json:"rooms"`
}

type policyStore struct {
	mu          sync.RWMutex
	file        string
	rooms       map[string]roomPolicy
	subscribers map[string]map[chan struct{}]struct{}
}

func openPolicyStore(path string) (*policyStore, error) {
	path = strings.TrimSpace(path)
	if path == "" {
		return nil, errors.New("corebridge: a persistent policy file is required")
	}
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return nil, fmt.Errorf("corebridge: create policy directory: %w", err)
	}
	store := &policyStore{file: path, rooms: make(map[string]roomPolicy), subscribers: make(map[string]map[chan struct{}]struct{})}
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return store, nil
	}
	if err != nil {
		return nil, fmt.Errorf("corebridge: read policies: %w", err)
	}
	var document policyDocument
	if err := json.Unmarshal(data, &document); err != nil {
		return nil, fmt.Errorf("corebridge: decode policies: %w", err)
	}
	if document.Version != 1 || document.Rooms == nil {
		return nil, errors.New("corebridge: unsupported policy document")
	}
	for id, policy := range document.Rooms {
		if id == "" || (policy.ControlMode != "everyone" && policy.ControlMode != "host") || policy.ControlVersion < 0 {
			return nil, errors.New("corebridge: invalid persisted room policy")
		}
	}
	store.rooms = document.Rooms
	return store, nil
}

func (s *policyStore) get(roomID string) roomPolicy {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.getLocked(roomID)
}

func (s *policyStore) getLocked(roomID string) roomPolicy {
	if policy, ok := s.rooms[roomID]; ok {
		return policy
	}
	return roomPolicy{ControlMode: "everyone", ControlVersion: 0}
}

func (s *policyStore) set(roomID, mode string, expected int64) (roomPolicy, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	current := s.getLocked(roomID)
	if current.ControlVersion != expected {
		return current, errPolicyConflict
	}
	if current.ControlVersion == math.MaxInt64 {
		return current, errors.New("control policy revision exhausted")
	}
	next := roomPolicy{ControlMode: mode, ControlVersion: current.ControlVersion + 1}
	_, existed := s.rooms[roomID]
	s.rooms[roomID] = next
	if err := s.persistLocked(s.rooms); err != nil {
		if existed {
			s.rooms[roomID] = current
		} else {
			delete(s.rooms, roomID)
		}
		return current, err
	}
	for subscriber := range s.subscribers[roomID] {
		// A wake-up means "read the current policy", not a queued old revision.
		// Coalescing keeps slow clients from blocking policy commits or rolling back.
		select {
		case subscriber <- struct{}{}:
		default:
		}
	}
	return next, nil
}

func (s *policyStore) persistLocked(rooms map[string]roomPolicy) error {
	data, err := json.Marshal(policyDocument{Version: 1, Rooms: rooms})
	if err != nil {
		return err
	}
	directory, err := os.Open(filepath.Dir(s.file))
	if err != nil {
		return err
	}
	defer directory.Close()
	file, err := os.CreateTemp(filepath.Dir(s.file), ".room-policy-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	if _, err := file.Write(data); err != nil {
		_ = file.Close()
		return err
	}
	if err := file.Sync(); err != nil {
		_ = file.Close()
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	if err := os.Rename(file.Name(), s.file); err != nil {
		return err
	}
	// The rename is already committed. Directory sync is best-effort on filesystems
	// which do not implement it; never leave in-memory policy behind a committed file.
	_ = directory.Sync()
	return nil
}

func (s *policyStore) subscribe(roomID string) (<-chan struct{}, func()) {
	channel := make(chan struct{}, 1)
	s.mu.Lock()
	if s.subscribers[roomID] == nil {
		s.subscribers[roomID] = make(map[chan struct{}]struct{})
	}
	s.subscribers[roomID][channel] = struct{}{}
	s.mu.Unlock()
	return channel, func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		delete(s.subscribers[roomID], channel)
		if len(s.subscribers[roomID]) == 0 {
			delete(s.subscribers, roomID)
		}
	}
}
