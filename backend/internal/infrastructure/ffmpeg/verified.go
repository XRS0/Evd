package ffmpeg

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
)

// RemuxVerified writes an MP4 only to a caller-owned empty staging file.
// The caller owns both files and must discard the staging file on any error.
func RemuxVerified(ctx context.Context, input, output string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	input, err := filepath.Abs(input)
	if err != nil {
		return err
	}
	output, err = filepath.Abs(output)
	if err != nil {
		return err
	}
	src, err := os.Lstat(input)
	if err != nil {
		return err
	}
	dst, err := os.Lstat(output)
	if err != nil {
		return err
	}
	if !src.Mode().IsRegular() || src.Size() == 0 || !dst.Mode().IsRegular() || dst.Size() != 0 || os.SameFile(src, dst) {
		return errors.New("need distinct regular files and an empty remux destination")
	}
	before, err := verifiedProbe(ctx, input, "matroska")
	if err != nil {
		return err
	}
	tracks, err := verifiedPlan(before)
	if err != nil {
		return err
	}
	// Probing large inputs can take time. Recheck the caller's empty file
	// immediately before giving the muxer permission to overwrite it.
	if current, err := os.Lstat(output); err != nil || !os.SameFile(dst, current) || current.Size() != 0 {
		return errors.New("staging file changed before remux")
	}
	if err := verifiedCommand(ctx, "ffmpeg", verifiedArgs(input, output, tracks), nil); err != nil {
		return err
	}
	written, err := os.Lstat(output)
	if err != nil || !os.SameFile(dst, written) || written.Size() == 0 {
		return errors.New("invalid staging file after remux")
	}
	after, err := verifiedProbe(ctx, output, "mov")
	if err != nil {
		return err
	}
	if err := verifyMetadata(before, after, tracks); err != nil {
		return err
	}
	if err := verifyPackets(ctx, input, output, before, after, tracks); err != nil {
		return err
	}
	// Decode every copied stream and the browser track from the actual MP4.
	args := []string{"-v", "error", "-nostdin", "-xerror", "-err_detect", "explode", "-threads", "2",
		"-protocol_whitelist", "file", "-f", "mov", "-i", output, "-map", "0:v", "-map", "0:a?", "-f", "null", "-"}
	if err := verifiedCommand(ctx, "ffmpeg", args, nil); err != nil {
		return err
	}
	current, err := os.Lstat(input)
	if err != nil || !os.SameFile(src, current) || src.Size() != current.Size() || !src.ModTime().Equal(current.ModTime()) {
		return errors.New("input changed during verification")
	}
	current, err = os.Lstat(output)
	if err != nil || !os.SameFile(written, current) || written.Size() != current.Size() || !written.ModTime().Equal(current.ModTime()) {
		return errors.New("staging file changed during verification")
	}
	return ctx.Err()
}

type verifiedStream struct {
	Index                   int
	Type                    string `json:"codec_type"`
	Codec                   string `json:"codec_name"`
	Tag                     string `json:"codec_tag_string"`
	Pixel                   string `json:"pix_fmt"`
	Width, Height, Channels int
	Layout                  string `json:"channel_layout"`
	Rate                    string `json:"sample_rate"`
	Extra                   string `json:"extradata_hash"`
	Disposition             map[string]int
	Tags                    struct {
		Title, Language string
		Handler         string `json:"handler_name"`
	}
}

type verifiedMedia struct {
	Streams  []verifiedStream
	Chapters []struct {
		Start float64 `json:"start_time,string"`
		End   float64 `json:"end_time,string"`
		Tags  struct{ Title string }
	}
	Format struct {
		Name     string  `json:"format_name"`
		Start    float64 `json:"start_time,string"`
		Duration float64 `json:"duration,string"`
		Tags     struct{ Title string }
	}
}

func verifiedProbe(ctx context.Context, path, format string) (verifiedMedia, error) {
	var media verifiedMedia
	const fields = "stream=index,codec_type,codec_name,codec_tag_string,pix_fmt,width,height,channels,channel_layout,sample_rate,extradata_hash" +
		":stream_disposition:stream_tags=language,title,handler_name:chapter=start_time,end_time:chapter_tags=title:format=format_name,start_time,duration:format_tags=title"
	args := []string{"-v", "error", "-of", "json", "-show_data_hash", "sha256", "-show_entries", fields,
		"-protocol_whitelist", "file", "-f", format, "-i", path}
	err := verifiedCommand(ctx, "ffprobe", args, func(r io.Reader) error {
		data, err := io.ReadAll(io.LimitReader(r, 4<<20))
		if err != nil {
			return err
		}
		if err := json.Unmarshal(data, &media); err != nil {
			return fmt.Errorf("invalid remux metadata: %w", err)
		}
		if len(media.Streams) == 0 || media.Format.Duration <= 0 || !strings.Contains(media.Format.Name, format) {
			return errors.New("invalid remux format or duration")
		}
		for i, s := range media.Streams {
			if s.Index != i {
				return errors.New("ambiguous stream order")
			}
		}
		return nil
	})
	return media, err
}

type verifiedTrack struct {
	source  verifiedStream
	browser bool
}

func (t verifiedTrack) name() string {
	name := t.source.Tags.Title
	if name == "" {
		name = t.source.Tags.Handler
	}
	if t.browser {
		name = strings.TrimSpace(name + " (AAC)")
	}
	return name
}

func verifiedPlan(media verifiedMedia) ([]verifiedTrack, error) {
	var video, audio, subtitles []verifiedTrack
	for _, s := range media.Streams {
		if s.Disposition["attached_pic"] != 0 || s.Disposition["still_image"] != 0 {
			return nil, errors.New("cover art is not supported by verified MP4 import")
		}
		track := verifiedTrack{source: s}
		switch s.Type {
		case "video":
			if s.Codec != "h264" || s.Pixel != "yuv420p" || s.Width <= 0 || s.Height <= 0 || s.Extra == "" {
				return nil, fmt.Errorf("unsupported video %d: %s %s", s.Index, s.Codec, s.Pixel)
			}
			video = append(video, track)
		case "audio":
			switch s.Codec {
			case "aac", "ac3", "eac3", "dts":
			default:
				return nil, fmt.Errorf("unsupported audio %d: %s", s.Index, s.Codec)
			}
			if s.Channels <= 0 || s.Rate == "" || s.Rate == "0" {
				return nil, fmt.Errorf("invalid audio %d", s.Index)
			}
			if len(audio) == 0 && s.Codec != "aac" {
				audio = append(audio, verifiedTrack{source: s, browser: true})
			}
			audio = append(audio, track)
		case "subtitle":
			if s.Codec != "subrip" {
				return nil, fmt.Errorf("unsupported subtitle %d: %s", s.Index, s.Codec)
			}
			subtitles = append(subtitles, track)
		default:
			return nil, fmt.Errorf("unsupported stream %d: %s", s.Index, s.Type)
		}
	}
	if len(video) == 0 {
		return nil, errors.New("no video stream")
	}
	return append(append(video, audio...), subtitles...), nil
}

func verifiedArgs(input, output string, tracks []verifiedTrack) []string {
	args := []string{"-v", "error", "-nostdin", "-xerror", "-y", "-copyts", "-err_detect", "explode",
		"-protocol_whitelist", "file", "-f", "matroska", "-i", input, "-map_metadata", "0", "-map_chapters", "0", "-c", "copy"}
	for i, track := range tracks {
		out := strconv.Itoa(i)
		args = append(args, "-map", "0:"+strconv.Itoa(track.source.Index))
		switch {
		case track.browser:
			args = append(args, "-c:"+out, "aac", "-b:"+out, "192k", "-ac:"+out, "2", "-ar:"+out, "48000", "-disposition:"+out, "default")
		case track.source.Type == "subtitle":
			args = append(args, "-c:"+out, "mov_text")
		}
		if name := track.name(); name != "" {
			args = append(args, "-metadata:s:"+out, "handler_name="+name)
		}
	}
	return append(args, "-avoid_negative_ts", "disabled", "-max_muxing_queue_size", "2048", "-movflags", "+faststart", "-f", "mp4", output)
}

func verifyMetadata(before, after verifiedMedia, tracks []verifiedTrack) error {
	if math.Abs(before.Format.Duration-after.Format.Duration) > 0.05 || math.Abs(before.Format.Start-after.Format.Start) > 0.05 ||
		before.Format.Tags.Title != after.Format.Tags.Title {
		return errors.New("container timing or title changed")
	}
	if len(before.Chapters) != len(after.Chapters) {
		return errors.New("chapter count changed")
	}
	for i, ch := range before.Chapters {
		got := after.Chapters[i]
		if math.Abs(got.Start-ch.Start) > 0.001 || math.Abs(got.End-ch.End) > 0.001 || got.Tags.Title != ch.Tags.Title {
			return fmt.Errorf("chapter %d changed", i)
		}
	}
	streams := after.Streams
	// The MP4 muxer writes a dedicated QuickTime chapter track.
	if len(before.Chapters) != 0 && len(streams) == len(tracks)+1 {
		ch := streams[len(tracks)]
		if ch.Type == "data" && ch.Codec == "bin_data" && ch.Tag == "text" {
			streams = streams[:len(tracks)]
		}
	}
	if len(streams) != len(tracks) {
		return errors.New("stream count changed")
	}
	for i, track := range tracks {
		s, got := track.source, streams[i]
		lang := s.Tags.Language
		if lang == "" {
			lang = "und"
		}
		if s.Type != got.Type || !strings.EqualFold(lang, got.Tags.Language) || (track.name() != "" && track.name() != got.Tags.Handler) {
			return fmt.Errorf("stream %d type, language or name changed", i)
		}
		if track.browser {
			if got.Codec != "aac" || got.Channels != 2 || got.Rate != "48000" || got.Disposition["default"] != 1 {
				return errors.New("invalid AAC compatibility track")
			}
			continue
		}
		for name, value := range s.Disposition {
			if value != 0 && got.Disposition[name] != value {
				return fmt.Errorf("stream %d lost disposition %s", i, name)
			}
		}
		if s.Type == "subtitle" {
			if got.Codec != "mov_text" {
				return fmt.Errorf("invalid MP4 subtitle %d", i)
			}
			continue
		}
		if s.Codec != got.Codec || s.Width != got.Width || s.Height != got.Height || s.Pixel != got.Pixel ||
			s.Channels != got.Channels || s.Layout != got.Layout || s.Rate != got.Rate || s.Extra != got.Extra {
			return fmt.Errorf("stream %d codec parameters changed", i)
		}
	}
	return nil
}

// Some demuxers report a truncated input on stderr yet return success.
func verifiedCommand(ctx context.Context, binary string, args []string, read func(io.Reader) error) error {
	cmd := exec.CommandContext(ctx, binary, args...)
	var stderr limitedCatalogBuffer
	cmd.Stderr = &stderr
	var runErr, readErr error
	if read == nil {
		runErr = cmd.Run()
	} else {
		stdout, err := cmd.StdoutPipe()
		if err != nil {
			return err
		}
		if err := cmd.Start(); err != nil {
			return catalogCommandError(ctx, binary, err, "")
		}
		readErr = read(stdout)
		if readErr != nil {
			_ = cmd.Process.Kill()
		}
		runErr = cmd.Wait()
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if readErr != nil {
		return fmt.Errorf("%s verification: %w: %s", binary, readErr, strings.TrimSpace(stderr.String()))
	}
	if runErr != nil {
		return catalogCommandError(ctx, binary, runErr, stderr.String())
	}
	if stderr.Len() != 0 {
		return fmt.Errorf("%s verification: %s", binary, strings.TrimSpace(stderr.String()))
	}
	return nil
}
