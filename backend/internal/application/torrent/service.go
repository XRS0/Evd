package torrent

import (
	"encoding/base64"
	"errors"
	"io"
	"math"
	"sort"
	"strings"

	"evd/internal/domain/torrent"
)

const maxDisplayNameLength = 120

// Service handles torrent use cases.
type Service struct {
	gateway Gateway
}

// NewService creates torrent use-case service with injected gateway.
func NewService(gateway Gateway) *Service {
	return &Service{gateway: gateway}
}

// Enabled reports whether torrent backend is available.
func (s *Service) Enabled() bool {
	return s.gateway.Enabled()
}

// List returns torrents newest-first, with a stable ID tie-breaker.
func (s *Service) List() ([]torrent.Info, error) {
	items, err := s.gateway.List()
	if err != nil {
		return nil, err
	}
	sort.Slice(items, func(i, j int) bool {
		if items[i].AddedDate == items[j].AddedDate {
			return items[i].ID > items[j].ID
		}
		return items[i].AddedDate > items[j].AddedDate
	})
	return items, nil
}

// AddTorrent validates and submits torrent metadata.
func (s *Service) AddTorrent(r io.Reader, displayName string) error {
	data, err := io.ReadAll(io.LimitReader(r, 5<<20))
	if err != nil {
		return err
	}
	if len(data) == 0 {
		return io.ErrUnexpectedEOF
	}

	title := strings.TrimSpace(displayName)
	if len([]rune(title)) > maxDisplayNameLength {
		return errors.New("display name is too long")
	}

	metainfo := base64.StdEncoding.EncodeToString(data)
	return s.gateway.AddTorrent(metainfo, title)
}

// Start resumes a stopped torrent in Transmission.
func (s *Service) Start(id int) error {
	if !s.Enabled() {
		return errors.New("Transmission is not configured")
	}
	if id <= 0 {
		return errors.New("invalid torrent id")
	}
	return s.gateway.Start(id)
}

// Stop pauses an active torrent or seeding session in Transmission.
func (s *Service) Stop(id int) error {
	if !s.Enabled() {
		return errors.New("Transmission is not configured")
	}
	if id <= 0 {
		return errors.New("invalid torrent id")
	}
	return s.gateway.Stop(id)
}

// Remove removes a torrent from the engine without deleting its downloaded files.
func (s *Service) Remove(id int) error {
	if !s.Enabled() {
		return errors.New("Transmission is not configured")
	}
	if id <= 0 {
		return errors.New("invalid torrent id")
	}
	return s.gateway.Remove(id)
}

// SelectFile makes one torrent file the only active download and starts it.
func (s *Service) SelectFile(id, fileIndex int) error {
	if !s.Enabled() {
		return errors.New("Transmission is not configured")
	}
	if id <= 0 || fileIndex < 0 {
		return errors.New("invalid torrent or file index")
	}
	return s.gateway.SelectFile(id, fileIndex)
}

// SelectFiles replaces the whole selection in one operation, including for a single video.
func (s *Service) SelectFiles(id int, fileIndexes []int) error {
	if !s.Enabled() {
		return errors.New("Transmission is not configured")
	}
	if id <= 0 || len(fileIndexes) == 0 {
		return torrent.ErrInvalidSelection
	}
	seen := make(map[int]bool, len(fileIndexes))
	for _, index := range fileIndexes {
		if index < 0 || seen[index] {
			return torrent.ErrInvalidSelection
		}
		seen[index] = true
	}
	return s.gateway.SelectFiles(id, fileIndexes)
}

// EnableStreaming enables sequential download for faster preview playback.
func (s *Service) EnableStreaming(id int) error {
	if !s.Enabled() {
		return errors.New("Transmission is not configured")
	}
	return s.gateway.SetSequentialDownload(id, true)
}

// SetStreamingFocus prioritizes torrent download around current playback position.
func (s *Service) SetStreamingFocus(id, fileIndex int, currentTime, duration float64) error {
	if !s.Enabled() {
		return errors.New("Transmission is not configured")
	}
	if id <= 0 || fileIndex < 0 {
		return errors.New("invalid torrent or file index")
	}

	positionRatio := 0.0
	if !math.IsNaN(currentTime) && !math.IsInf(currentTime, 0) && currentTime > 0 &&
		!math.IsNaN(duration) && !math.IsInf(duration, 0) && duration > 0 {
		positionRatio = currentTime / duration
	}

	if positionRatio < 0 {
		positionRatio = 0
	}
	if positionRatio > 1 {
		positionRatio = 1
	}

	return s.gateway.SetStreamingFocus(id, fileIndex, positionRatio)
}
