package ffmpeg

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os/exec"
	"strconv"
	"strings"

	"evd/internal/application/catalog"
)

// CatalogAdapter is independent of the incumbent converter and never writes its files.
type CatalogAdapter struct{}

var _ catalog.Engine = CatalogAdapter{}

func (CatalogAdapter) Probe(ctx context.Context, path string) (catalog.Probe, error) {
	var probe catalog.Probe
	cmd := exec.CommandContext(ctx, "ffprobe", "-v", "error", "-show_entries", "stream=index,codec_name,codec_type,pix_fmt,width,height,channels,start_time,duration:stream_disposition=default,attached_pic:stream_tags=language,title,handler_name:format=start_time,duration,format_name", "-of", "json", path)
	var stderr limitedCatalogBuffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		return probe, catalogCommandError(ctx, "ffprobe", err, stderr.String())
	}
	if err := json.Unmarshal(out, &probe); err != nil {
		return probe, fmt.Errorf("decode ffprobe: %w", err)
	}
	// MP4 stores track names in the handler, whereas MKV uses title tags.
	for i := range probe.Streams {
		stream := &probe.Streams[i]
		if stream.Tags["title"] != "" || (stream.CodecType != "audio" && stream.CodecType != "subtitle") {
			continue
		}
		switch name := stream.Tags["handler_name"]; name {
		case "", "SoundHandler", "SubtitleHandler", "TextHandler":
		default:
			stream.Tags["title"] = name
		}
	}
	return probe, nil
}

func (CatalogAdapter) Thumbnail(ctx context.Context, source, output string, at float64) error {
	args := []string{"-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-ss", strconv.FormatFloat(at, 'f', 3, 64), "-i", source,
		"-map", "0:V:0", "-an", "-sn", "-frames:v", "1", "-vf", "scale=480:270:force_original_aspect_ratio=decrease", "-c:v", "mjpeg", "-q:v", "3", "-threads", "1", "-fs", "4194305", "-update", "1", "-f", "image2", output}
	return catalogRun(ctx, args, nil)
}

func (CatalogAdapter) Subtitles(ctx context.Context, source, output string, stream int) error {
	return catalogRun(ctx, []string{"-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-copyts", "-start_at_zero", "-i", source,
		"-map", "0:" + strconv.Itoa(stream), "-vn", "-an", "-c:s", "webvtt", "-fs", "67108865", "-f", "webvtt", output}, nil)
}

func (CatalogAdapter) Rendition(ctx context.Context, plan catalog.RenditionPlan, output string, onProgress func(catalog.Progress)) error {
	return catalogRun(ctx, catalogRenditionArgs(plan, output), onProgress)
}

func catalogRenditionArgs(plan catalog.RenditionPlan, output string) []string {
	args := []string{"-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-copyts", "-start_at_zero", "-i", plan.Source}
	videoInput := "0:" + strconv.Itoa(plan.VideoIndex)
	if plan.VideoSource != "" && plan.VideoSource != plan.Source {
		args = append(args, "-i", plan.VideoSource)
		videoInput = "1:v:0"
	}
	if plan.SubtitleIndex != nil {
		args = append(args, "-filter_complex_threads", "1", "-filter_complex", "["+videoInput+"][0:"+strconv.Itoa(*plan.SubtitleIndex)+"]overlay=eof_action=pass:shortest=0,scale=trunc(iw/2)*2:trunc(ih/2)*2[burned]", "-map", "[burned]")
	} else {
		args = append(args, "-map", videoInput)
	}
	if plan.AudioIndex != nil {
		args = append(args, "-map", "0:"+strconv.Itoa(*plan.AudioIndex))
	} else {
		args = append(args, "-an")
	}
	args = append(args, "-sn", "-dn", "-map_metadata", "-1", "-map_chapters", "-1")
	if plan.CopyVideo && plan.SubtitleIndex == nil {
		args = append(args, "-c:v", "copy")
	} else {
		args = append(args, "-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-pix_fmt", "yuv420p", "-threads", "2", "-fps_mode:v", "passthrough")
		if plan.SubtitleIndex == nil {
			args = append(args, "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2")
		}
	}
	if plan.AudioIndex != nil {
		if plan.AudioCodec == "aac" {
			args = append(args, "-c:a", "copy")
		} else {
			args = append(args, "-c:a", "aac", "-b:a", "192k", "-ac", "2", "-ar", "48000")
		}
		args = append(args, "-disposition:a:0", "default")
	}
	args = append(args, "-avoid_negative_ts", "disabled", "-max_muxing_queue_size", "2048", "-movflags", "+faststart", "-f", "mp4")
	if plan.MaxBytes > 0 {
		args = append(args, "-fs", strconv.FormatInt(plan.MaxBytes+1, 10))
	}
	return append(args, "-progress", "pipe:1", "-nostats", output)
}

func catalogRun(ctx context.Context, args []string, onProgress func(catalog.Progress)) error {
	cmd := exec.CommandContext(ctx, "ffmpeg", args...)
	var stderr limitedCatalogBuffer
	cmd.Stderr = &stderr
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return catalogCommandError(ctx, "ffmpeg", err, "")
	}
	scanner := bufio.NewScanner(stdout)
	var progress catalog.Progress
	for scanner.Scan() {
		key, value, ok := strings.Cut(scanner.Text(), "=")
		if !ok {
			continue
		}
		switch key {
		case "out_time_us":
			progress.ProcessedSeconds = math.Max(0, catalogNumber(value)/1e6)
		case "speed":
			value = strings.TrimSuffix(value, "x")
			if speed, err := strconv.ParseFloat(value, 64); err == nil && speed > 0 && !math.IsNaN(speed) && !math.IsInf(speed, 0) {
				progress.Speed = &speed
			} else {
				progress.Speed = nil
			}
		case "progress":
			progress.Finalizing = value == "end"
			if onProgress != nil {
				onProgress(progress)
			}
		}
	}
	readErr := scanner.Err()
	if readErr != nil {
		_ = cmd.Process.Kill()
	}
	if err := cmd.Wait(); err != nil {
		return catalogCommandError(ctx, "ffmpeg", err, stderr.String())
	}
	if readErr != nil {
		return readErr
	}
	return nil
}

func catalogNumber(value string) float64 {
	n, err := strconv.ParseFloat(value, 64)
	if err != nil || math.IsNaN(n) || math.IsInf(n, 0) {
		return 0
	}
	return n
}

// Bound diagnostics: corrupt input must not grow the product process indefinitely.
type limitedCatalogBuffer struct{ bytes.Buffer }

func (b *limitedCatalogBuffer) Write(p []byte) (int, error) {
	n := len(p)
	if b.Len() < 16*1024 {
		keep := 16*1024 - b.Len()
		if keep > n {
			keep = n
		}
		_, _ = b.Buffer.Write(p[:keep])
	}
	return n, nil
}

func catalogCommandError(ctx context.Context, binary string, err error, details string) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if errors.Is(err, exec.ErrNotFound) {
		return fmt.Errorf("%s is not installed: %w", binary, err)
	}
	return fmt.Errorf("%s failed: %w: %s", binary, err, strings.TrimSpace(details))
}

var _ io.Writer = (*limitedCatalogBuffer)(nil)
