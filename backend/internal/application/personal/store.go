package personal

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

const maxDocumentBytes = 64 << 20

func emptyDocument() document {
	return document{Version: 1, History: make(map[string]historyRecord), Later: make(map[string]laterRecord), OperationIDs: make([]string, 0)}
}

func loadDocument(path string) (document, error) {
	file, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return emptyDocument(), nil
	}
	if err != nil {
		return document{}, fmt.Errorf("personal: read account: %w", err)
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxDocumentBytes {
		return document{}, errors.New("personal: invalid account file")
	}
	decoder := json.NewDecoder(io.LimitReader(file, maxDocumentBytes+1))
	decoder.DisallowUnknownFields()
	var state document
	if err := decoder.Decode(&state); err != nil {
		return document{}, fmt.Errorf("personal: decode account: %w", err)
	}
	var extra any
	if err := decoder.Decode(&extra); err != io.EOF {
		return document{}, errors.New("personal: trailing account data")
	}
	if state.Version != 1 || state.Revision < 0 || state.Revision > maxJSONInteger ||
		state.HistoryClearedAt < 0 || state.HistoryClearedAt > maxJSONInteger ||
		state.History == nil || state.Later == nil || len(state.History) > MaxHistory ||
		len(state.Later) > maxLaterRecords || len(state.OperationIDs) > MaxOperationIDs {
		return document{}, errors.New("personal: invalid account document")
	}
	for path, record := range state.History {
		if err := validateEntry(record.Entry); err != nil || record.Entry.Path != path ||
			record.Position.At != record.Entry.LastWatchedAt || !validClock(record.Position, false) ||
			!validClock(record.Completion, record.Entry.Completed == nil) {
			return document{}, errors.New("personal: invalid persisted history")
		}
	}
	enabled := 0
	for path, record := range state.Later {
		if !validPath(path) || !validClock(record.Clock, false) || record.ForgottenAt < 0 || record.ForgottenAt > maxJSONInteger {
			return document{}, errors.New("personal: invalid persisted watch-later state")
		}
		if record.Enabled {
			enabled++
		}
	}
	if enabled > MaxWatchLater {
		return document{}, errors.New("personal: oversized persisted watch-later list")
	}
	for _, id := range state.OperationIDs {
		if err := validateOperation(Operation{ID: id, At: 1, Type: "clear_history"}); err != nil {
			return document{}, errors.New("personal: invalid persisted operation ID")
		}
	}
	return state, nil
}

func validClock(value clock, empty bool) bool {
	if empty && value == (clock{}) {
		return true
	}
	return validTimestamp(value.At) && value.Priority >= 0 && value.Priority <= 2 && len(value.ID) > 0 && len(value.ID) <= maxIDBytes
}

func persistDocument(path string, state document) error {
	data, err := json.Marshal(state)
	if err != nil {
		return err
	}
	if len(data) > maxDocumentBytes {
		return fmt.Errorf("%w: account storage limit exceeded", ErrInvalid)
	}
	directory, err := os.Open(filepath.Dir(path))
	if err != nil {
		return err
	}
	defer directory.Close()
	file, err := os.CreateTemp(filepath.Dir(path), ".personal-*")
	if err != nil {
		return err
	}
	staged := file.Name()
	defer os.Remove(staged)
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
	// Preserve a private hard link until the directory has acknowledged the
	// replacement. This permits rollback even when post-rename fsync fails.
	backup := staged + ".previous"
	hadPrevious := true
	if err := os.Link(path, backup); err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			return err
		}
		hadPrevious = false
	}
	retainBackup := false
	if hadPrevious {
		defer func() {
			if !retainBackup {
				_ = os.Remove(backup)
			}
		}()
	}
	if err := directory.Sync(); err != nil {
		return err
	}
	if err := os.Rename(staged, path); err != nil {
		return err
	}
	if err := directory.Sync(); err != nil {
		var rollback error
		if hadPrevious {
			rollback = os.Rename(backup, path)
		} else {
			rollback = os.Remove(path)
		}
		if rollback == nil {
			rollback = directory.Sync()
		}
		if rollback != nil {
			retainBackup = true
			return fmt.Errorf("directory sync: %v; rollback: %w", err, rollback)
		}
		return err
	}
	return nil
}
