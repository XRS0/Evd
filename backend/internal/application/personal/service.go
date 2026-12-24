package personal

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
)

// Service reads durable state under bounded striped account locks. It has no
// account cache to outlive a failed commit or grow with abandoned accounts.
// The directory must have a single writer process, like the product policy file.
type Service struct {
	dir     string
	locks   [64]sync.Mutex
	persist func(string, document) error
}

func NewService(dir string) (*Service, error) {
	if strings.TrimSpace(dir) == "" {
		return nil, fmt.Errorf("personal: a persistent directory is required")
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, fmt.Errorf("personal: create directory: %w", err)
	}
	if err := os.Chmod(dir, 0700); err != nil {
		return nil, fmt.Errorf("personal: protect directory: %w", err)
	}
	return &Service{dir: dir, persist: persistDocument}, nil
}

func (s *Service) account(userID string) (string, *sync.Mutex, error) {
	if strings.TrimSpace(userID) == "" {
		return "", nil, ErrUnauthenticated
	}
	// Validated core identity is opaque. Hashing prevents path traversal, exposes
	// no account identifiers in filenames, and does not conflate similar IDs.
	digest := sha256.Sum256([]byte(userID))
	return filepath.Join(s.dir, hex.EncodeToString(digest[:])+".json"), &s.locks[int(digest[0])%len(s.locks)], nil
}

func (s *Service) Snapshot(userID string) (Snapshot, error) {
	path, lock, err := s.account(userID)
	if err != nil {
		return Snapshot{}, err
	}
	lock.Lock()
	defer lock.Unlock()
	state, err := loadDocument(path)
	if err != nil {
		return Snapshot{}, err
	}
	return state.snapshot(), nil
}

// Apply commits an entire valid batch before returning its authoritative
// snapshot. Failed validation or persistence leaves both data and dedup IDs
// untouched, allowing an identical retry after a transient failure.
func (s *Service) Apply(userID string, operations []Operation) (Snapshot, error) {
	if len(operations) > MaxOperations {
		return Snapshot{}, fmt.Errorf("%w: at most %d operations are allowed", ErrInvalid, MaxOperations)
	}
	for _, operation := range operations {
		if err := validateOperation(operation); err != nil {
			return Snapshot{}, err
		}
	}
	path, lock, err := s.account(userID)
	if err != nil {
		return Snapshot{}, err
	}
	lock.Lock()
	defer lock.Unlock()
	state, err := loadDocument(path)
	if err != nil {
		return Snapshot{}, err
	}
	seen := make(map[string]struct{}, len(state.OperationIDs)+len(operations))
	for _, id := range state.OperationIDs {
		seen[id] = struct{}{}
	}
	changed := false
	for _, op := range operations {
		if _, exists := seen[op.ID]; exists {
			continue
		}
		if state.Revision == maxJSONInteger {
			return Snapshot{}, fmt.Errorf("personal: revision exhausted")
		}
		if err := state.apply(op); err != nil {
			return Snapshot{}, err
		}
		state.trimHistory()
		state.Revision++
		state.OperationIDs = append(state.OperationIDs, op.ID)
		seen[op.ID] = struct{}{}
		changed = true
	}
	if len(state.OperationIDs) > MaxOperationIDs {
		state.OperationIDs = state.OperationIDs[len(state.OperationIDs)-MaxOperationIDs:]
	}
	if changed {
		if err := s.persist(path, state); err != nil {
			return Snapshot{}, fmt.Errorf("personal: persist account: %w", err)
		}
	}
	return state.snapshot(), nil
}

func (d *document) apply(op Operation) error {
	switch op.Type {
	case "progress":
		if op.At > d.historyBarrier(op.Entry.Path) {
			d.position(*op.Entry, clock{At: op.Entry.LastWatchedAt, Priority: 1, ID: op.ID}, false)
		}
	case "watched":
		path := op.Path
		if op.Entry != nil {
			path = op.Entry.Path
		}
		if op.At <= d.historyBarrier(path) {
			break
		}
		if op.Entry != nil {
			entry := *op.Entry
			entry.Completed = nil // The watched operation's completed field is authoritative.
			d.position(entry, clock{At: entry.LastWatchedAt, Priority: 2, ID: op.ID}, false)
		}
		record, exists := d.History[path]
		if !exists {
			record.Entry = HistoryEntry{Path: path, Title: path, LastWatchedAt: op.At}
			if op.Entry != nil {
				record.Entry.Title = op.Entry.Title
			}
			record.Position = clock{At: op.At, Priority: 2, ID: op.ID}
		}
		version := clock{At: op.At, Priority: 2, ID: op.ID}
		if version.after(record.Completion) {
			record.Entry.Completed = op.Completed
			record.Completion = version
		}
		d.History[path] = record
	case "later":
		current, exists := d.Later[op.Path]
		if op.At <= current.ForgottenAt {
			break
		}
		version := clock{At: op.At, Priority: 1, ID: op.ID}
		if !exists || current.Imported || version.after(current.Clock) {
			if err := d.setLater(op.Path, laterRecord{Enabled: *op.Enabled, Clock: version}); err != nil {
				return err
			}
		}
	case "forget":
		current := d.Later[op.Path]
		if op.At <= current.ForgottenAt {
			break
		}
		current.ForgottenAt = op.At
		if current.Imported || current.Clock.At <= op.At {
			current.Enabled = false
			current.Imported = false
			current.Clock = clock{At: op.At, Priority: 2, ID: op.ID}
		}
		if err := d.setLater(op.Path, current); err != nil {
			return err
		}
		if record, exists := d.History[op.Path]; exists {
			if record.Position.At <= op.At && record.Completion.At <= op.At {
				delete(d.History, op.Path)
			} else if record.Completion.At <= op.At {
				record.Entry.Completed = nil
				record.Completion = clock{}
				d.History[op.Path] = record
			}
		}
	case "clear_history":
		if op.At > d.HistoryClearedAt {
			d.HistoryClearedAt = op.At
			for path, record := range d.History {
				if record.Position.At <= op.At && record.Completion.At <= op.At {
					delete(d.History, path)
				}
			}
		}
	case "merge":
		for _, entry := range op.History {
			d.position(entry, clock{At: entry.LastWatchedAt, ID: op.ID}, true)
		}
		for _, path := range op.WatchLater {
			// An imported list has no per-item timestamp. It may only fill
			// unknown paths, never beat even an older explicit removal.
			if _, exists := d.Later[path]; !exists {
				if err := d.setLater(path, laterRecord{Enabled: true, Clock: clock{At: op.At, ID: op.ID}, Imported: true}); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

func (d *document) position(entry HistoryEntry, version clock, imported bool) {
	if version.At <= d.historyBarrier(entry.Path) {
		return
	}
	record := d.History[entry.Path]
	if version.after(record.Position) {
		completed := record.Entry.Completed
		record.Entry = entry
		record.Entry.Completed = completed
		record.Position = version
	}
	if imported {
		// Bootstrap completion is useful only for an unknown state. A local
		// snapshot cannot unmark/mark authoritative explicit actions.
		if record.Entry.Completed == nil && entry.Completed != nil {
			record.Entry.Completed = entry.Completed
			record.Completion = version
		}
	} else if entry.Completed != nil && *entry.Completed && version.after(record.Completion) {
		// Ordinary progress, including completed=false, cannot unmark.
		// Only an actual finish newer than an explicit unmark may mark again.
		value := true
		record.Entry.Completed = &value
		record.Completion = version
	}
	d.History[entry.Path] = record
}

func (d *document) historyBarrier(path string) int64 {
	if forgottenAt := d.Later[path].ForgottenAt; forgottenAt > d.HistoryClearedAt {
		return forgottenAt
	}
	return d.HistoryClearedAt
}

func (d *document) setLater(path string, record laterRecord) error {
	previous, existed := d.Later[path]
	if previous.ForgottenAt > record.ForgottenAt {
		record.ForgottenAt = previous.ForgottenAt
	}
	if !existed && len(d.Later) >= maxLaterRecords {
		return fmt.Errorf("%w: watch-later removal retention is full", ErrInvalid)
	}
	if record.Enabled && (!existed || !previous.Enabled) {
		count := 0
		for _, item := range d.Later {
			if item.Enabled {
				count++
			}
		}
		if count >= MaxWatchLater {
			return fmt.Errorf("%w: watch-later list exceeds %d entries", ErrInvalid, MaxWatchLater)
		}
	}
	d.Later[path] = record
	return nil
}

func (d *document) orderedHistory() []HistoryEntry {
	entries := make([]HistoryEntry, 0, len(d.History))
	for _, record := range d.History {
		entries = append(entries, record.Entry)
	}
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].LastWatchedAt != entries[j].LastWatchedAt {
			return entries[i].LastWatchedAt > entries[j].LastWatchedAt
		}
		return entries[i].Path < entries[j].Path
	})
	return entries
}

func (d *document) trimHistory() {
	if len(d.History) <= MaxHistory {
		return
	}
	entries := d.orderedHistory()
	for _, entry := range entries[MaxHistory:] {
		delete(d.History, entry.Path)
	}
}

func (d *document) snapshot() Snapshot {
	later := make([]string, 0)
	for path, record := range d.Later {
		if record.Enabled {
			later = append(later, path)
		}
	}
	sort.Strings(later)
	return Snapshot{Revision: d.Revision, History: d.orderedHistory(), WatchLater: later, HistoryClearedAt: d.HistoryClearedAt}
}
