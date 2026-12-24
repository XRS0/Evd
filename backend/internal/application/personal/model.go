// Package personal stores account-scoped history as operations, never a replacing
// client snapshot. One product process owns the persistent directory.
package personal

import (
	"errors"
	"fmt"
	"math"
	"strings"
	"unicode/utf8"
)

const (
	MaxOperations         = 500
	MaxHistory            = 500
	MaxWatchLater         = 500
	MaxOperationIDs       = 8192
	maxLaterRecords       = 10000
	maxPathBytes          = 4096
	maxTitleBytes         = 1024
	maxIDBytes            = 128
	maxJSONInteger  int64 = 9007199254740991
)

var (
	ErrInvalid         = errors.New("invalid personal operation")
	ErrUnauthenticated = errors.New("personal account identity is required")
)

type HistoryEntry struct {
	Path          string  `json:"path"`
	Title         string  `json:"title"`
	CurrentTime   float64 `json:"currentTime"`
	Duration      float64 `json:"duration"`
	LastWatchedAt int64   `json:"lastWatchedAt"`
	Completed     *bool   `json:"completed,omitempty"`
}

type Snapshot struct {
	Revision         int64          `json:"revision"`
	History          []HistoryEntry `json:"history"`
	WatchLater       []string       `json:"watchLater"`
	HistoryClearedAt int64          `json:"historyClearedAt"`
}

type Operation struct {
	ID         string         `json:"id"`
	At         int64          `json:"at"`
	Type       string         `json:"type"`
	Entry      *HistoryEntry  `json:"entry,omitempty"`
	Path       string         `json:"path,omitempty"`
	Completed  *bool          `json:"completed,omitempty"`
	Enabled    *bool          `json:"enabled,omitempty"`
	History    []HistoryEntry `json:"history,omitempty"`
	WatchLater []string       `json:"watchLater,omitempty"`
}

// Ties use source priority, then immutable operation ID, so equal millisecond
// events converge independently of arrival order. Explicit actions win ties.
type clock struct {
	At       int64  `json:"at"`
	Priority int    `json:"priority"`
	ID       string `json:"id"`
}

func (c clock) after(other clock) bool {
	if c.At != other.At {
		return c.At > other.At
	}
	if c.Priority != other.Priority {
		return c.Priority > other.Priority
	}
	return c.ID > other.ID
}

type historyRecord struct {
	Entry      HistoryEntry `json:"entry"`
	Position   clock        `json:"position"`
	Completion clock        `json:"completion"`
}

type laterRecord struct {
	Enabled     bool  `json:"enabled"`
	Clock       clock `json:"clock"`
	Imported    bool  `json:"imported,omitempty"`
	ForgottenAt int64 `json:"forgottenAt,omitempty"`
}

type document struct {
	Version          int                      `json:"version"`
	Revision         int64                    `json:"revision"`
	HistoryClearedAt int64                    `json:"historyClearedAt"`
	History          map[string]historyRecord `json:"history"`
	Later            map[string]laterRecord   `json:"later"`
	OperationIDs     []string                 `json:"operationIds"`
}

func validPath(path string) bool {
	return strings.TrimSpace(path) != "" && len(path) <= maxPathBytes && utf8.ValidString(path) && !strings.ContainsRune(path, 0)
}

func validTimestamp(at int64) bool { return at > 0 && at <= maxJSONInteger }

func validateEntry(entry HistoryEntry) error {
	if !validPath(entry.Path) || len(entry.Title) > maxTitleBytes || !utf8.ValidString(entry.Title) ||
		!validTimestamp(entry.LastWatchedAt) || entry.CurrentTime < 0 || entry.Duration < 0 ||
		math.IsNaN(entry.CurrentTime) || math.IsInf(entry.CurrentTime, 0) || math.IsNaN(entry.Duration) || math.IsInf(entry.Duration, 0) {
		return fmt.Errorf("%w: invalid history entry", ErrInvalid)
	}
	return nil
}

func validateOperation(op Operation) error {
	if strings.TrimSpace(op.ID) == "" || len(op.ID) > maxIDBytes || !utf8.ValidString(op.ID) || !validTimestamp(op.At) {
		return fmt.Errorf("%w: id and positive millisecond timestamp are required", ErrInvalid)
	}
	if op.Entry != nil {
		if err := validateEntry(*op.Entry); err != nil {
			return err
		}
		if op.Path != "" && op.Path != op.Entry.Path {
			return fmt.Errorf("%w: entry and operation paths differ", ErrInvalid)
		}
	}
	switch op.Type {
	case "progress":
		if op.Entry == nil {
			return fmt.Errorf("%w: progress requires entry", ErrInvalid)
		}
	case "watched":
		if op.Completed == nil || (op.Entry == nil && !validPath(op.Path)) {
			return fmt.Errorf("%w: watched requires path or entry and completed", ErrInvalid)
		}
	case "later":
		if !validPath(op.Path) || op.Enabled == nil {
			return fmt.Errorf("%w: later requires path and enabled", ErrInvalid)
		}
	case "forget":
		if !validPath(op.Path) {
			return fmt.Errorf("%w: forget requires path", ErrInvalid)
		}
	case "clear_history":
	case "merge":
		if len(op.History) > MaxHistory || len(op.WatchLater) > MaxWatchLater {
			return fmt.Errorf("%w: import lists exceed %d entries", ErrInvalid, MaxHistory)
		}
		for _, entry := range op.History {
			if err := validateEntry(entry); err != nil {
				return err
			}
		}
		for _, path := range op.WatchLater {
			if !validPath(path) {
				return fmt.Errorf("%w: invalid watch-later path", ErrInvalid)
			}
		}
	default:
		return fmt.Errorf("%w: unknown operation type", ErrInvalid)
	}
	return nil
}
