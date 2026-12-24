package jobs

import (
	"errors"
	"net/url"
	"regexp"
	"strings"
)

type Request struct {
	URL      string `json:"url"`
	Port     int    `json:"port,omitempty"`
	Quality  int    `json:"quality,omitempty"`
	Audio    string `json:"audio,omitempty"`
	Subtitle string `json:"subtitle,omitempty"`
}

type Quality struct {
	Height   int   `json:"height"`
	FPS      int   `json:"fps"`
	Bytes    int64 `json:"bytes"`
	Combined bool  `json:"combined"`
}

type Audio struct {
	ID       string `json:"id"`
	Language string `json:"language"`
	Label    string `json:"label"`
	Bitrate  int    `json:"bitrate"`
	Bytes    int64  `json:"bytes"`
}

type Options struct {
	Title     string    `json:"title"`
	Duration  int       `json:"duration"`
	Port      int       `json:"port"`
	Qualities []Quality `json:"qualities"`
	Audio     []Audio   `json:"audio"`
	Subtitles []string  `json:"subtitles"`
}

// PublicError contains only fixed, user-facing text. Keep process output,
// filesystem errors and any signed URLs out of job and preview responses.
type PublicError string

func (e PublicError) Error() string { return string(e) }

func PublicMessage(err error) string {
	var message PublicError
	if errors.As(err, &message) {
		return message.Error()
	}
	if errors.Is(err, ErrBusy) {
		return "Загрузчик занят. Повторите попытку позже."
	}
	return "Не удалось подготовить видео. Повторите попытку позже."
}

const ErrSelection PublicError = "Указанный вариант недоступен. Обновите список и выберите другой."

var videoID = regexp.MustCompile(`^[A-Za-z0-9_-]{11}$`)

// Only canonical single-video URLs ever reach the extractor. Drop playlist
// parameters, timestamps and tracking IDs before deduplication or caching.
func normalizeYouTubeURL(raw string) (string, error) {
	if len(raw) > maxSourceURLLength {
		return "", ErrInvalidURL
	}
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.User != nil || (u.Scheme != "https" && u.Scheme != "http") || (u.Port() != "" && u.Port() != "80" && u.Port() != "443") {
		return "", ErrInvalidURL
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	path := strings.Trim(u.Path, "/")
	var id string
	switch host {
	case "youtu.be", "www.youtu.be":
		id = path
	case "youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "www.youtube-nocookie.com":
		if path == "watch" {
			id = u.Query().Get("v")
		} else if prefix, value, ok := strings.Cut(path, "/"); ok && (prefix == "shorts" || prefix == "embed" || prefix == "live" || prefix == "v") {
			id = value
		}
	}
	if !videoID.MatchString(id) {
		return "", ErrInvalidURL
	}
	return "https://www.youtube.com/watch?v=" + id, nil
}
