// Package catalog owns isolated, authenticated-by-caller media derivatives.
package catalog

import "errors"

var (
	ErrInvalid       = errors.New("invalid media request")
	ErrNotFound      = errors.New("media not found")
	ErrNotReady      = errors.New("media rendition is not ready")
	ErrBusy          = errors.New("media preparation queue is full")
	ErrCapacity      = errors.New("insufficient safe product media cache capacity")
	ErrSourceChanged = errors.New("source changed during media preparation; retry")
)

type PathStore interface {
	ResolveVideoPath(raw string) (rel, full string, err error)
	MP4Paths(rel string) (dir, path, url string)
}

type AudioTrack struct {
	Index     int    `json:"index"`
	Language  string `json:"language"`
	Title     string `json:"title"`
	Codec     string `json:"codec"`
	Channels  int    `json:"channels"`
	IsDefault bool   `json:"isDefault"`
}

type SubtitleTrack struct {
	Index     int    `json:"index"`
	Language  string `json:"language"`
	Title     string `json:"title"`
	Codec     string `json:"codec"`
	IsDefault bool   `json:"isDefault"`
	Kind      string `json:"kind"`
}

type MediaDetails struct {
	Path           string          `json:"path"`
	Duration       float64         `json:"duration"`
	Width          int             `json:"width"`
	Height         int             `json:"height"`
	VideoCodec     string          `json:"videoCodec"`
	AudioTracks    []AudioTrack    `json:"audioTracks"`
	SubtitleTracks []SubtitleTrack `json:"subtitleTracks"`
	ThumbnailURL   string          `json:"thumbnailUrl"`
}

type Selection struct {
	Path          string `json:"path"`
	AudioIndex    *int   `json:"audioIndex,omitempty"`
	SubtitleIndex *int   `json:"subtitleIndex,omitempty"`
}

type PreparationJob struct {
	ID           string   `json:"id"`
	Status       string   `json:"status"`
	Phase        string   `json:"phase"`
	Progress     float64  `json:"progress"`
	DurationSec  float64  `json:"durationSec"`
	ProcessedSec float64  `json:"processedSec"`
	Speed        *float64 `json:"speed"`
	ETASeconds   *float64 `json:"etaSeconds"`
	URL          string   `json:"url"`
	Error        string   `json:"error"`
}
