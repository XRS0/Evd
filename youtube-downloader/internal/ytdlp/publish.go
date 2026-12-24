package ytdlp

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	"evd-youtube-downloader/internal/jobs"
)

const errVerify jobs.PublicError = "Не удалось проверить видео, звук или выбранные субтитры в MP4. Обновите список и повторите попытку."

// yt-dlp can exit successfully with only a warning about missing subtitles.
// Check the actual container before allowing the library to see it.
func verifyMP4(parent context.Context, path string, input jobs.Request) error {
	ctx, cancel := context.WithTimeout(parent, 20*time.Second)
	defer cancel()
	data, err := exec.CommandContext(ctx, "ffprobe", "-v", "error", "-protocol_whitelist", "file", "-f", "mov",
		"-show_entries", "stream=codec_name,width,height", "-of", "json", path).Output()
	var info struct {
		Streams []struct {
			Name          string `json:"codec_name"`
			Width, Height int
		}
	}
	if err != nil || json.Unmarshal(data, &info) != nil {
		return errVerify
	}
	var video, audio, subtitle bool
	for _, stream := range info.Streams {
		switch stream.Name {
		case "h264":
			height := min(stream.Width, stream.Height)
			video = height > 0 && (input.Quality == 0 || input.Quality == height)
		case "aac":
			audio = true
		case "mov_text":
			subtitle = true
		}
	}
	if !video || !audio || (input.Subtitle != "" && !subtitle) {
		return errVerify
	}
	return nil
}

// The private temporary directory can be on a different filesystem than
// the library. Publish with a no-replace link on the destination filesystem.
func publish(ctx context.Context, path, target string, input jobs.Request) error {
	src, err := os.Open(path)
	if err != nil {
		return errSave
	}
	defer src.Close()
	out, err := os.CreateTemp(filepath.Dir(target), ".youtube-*.part")
	if err != nil {
		return errSave
	}
	defer os.Remove(out.Name())
	_, err = io.Copy(out, src)
	if err == nil {
		err = out.Chmod(0644)
	}
	if err == nil {
		err = out.Sync()
	}
	if closeErr := out.Close(); err != nil || closeErr != nil || ctx.Err() != nil {
		return errSave
	}
	if err = os.Link(out.Name(), target); err == nil {
		return nil
	}
	if errors.Is(err, os.ErrExist) {
		info, statErr := os.Lstat(target)
		if statErr == nil && info.Mode().IsRegular() {
			return verifyMP4(ctx, target, input)
		}
	}
	return errSave
}
