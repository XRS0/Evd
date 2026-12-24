package cataloghttp

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"image/jpeg"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"evd/internal/application/catalog"
	"evd/internal/infrastructure/ffmpeg"
	"evd/internal/infrastructure/filesystem"
)

// This opt-in fixture exercises real FFmpeg/ffprobe, including timestamp offsets,
// two distinguishable audio streams, SubRip text and an actual PGS bitmap stream.
func TestRealMediaCatalogue(t *testing.T) {
	if os.Getenv("EVD_FFMPEG_INTEGRATION") != "1" {
		t.Skip("set EVD_FFMPEG_INTEGRATION=1 to exercise real FFmpeg")
	}
	for _, binary := range []string{"ffmpeg", "ffprobe"} {
		if _, err := exec.LookPath(binary); err != nil {
			t.Fatal(err)
		}
	}
	root := t.TempDir()
	if outputDir := os.Getenv("EVD_MEDIA_FIXTURE_DIR"); outputDir != "" {
		t.Cleanup(func() { preserveFixture(t, root, outputDir) })
	}
	text := filepath.Join(root, "captions.srt")
	if err := os.WriteFile(text, []byte("1\n00:00:01,000 --> 00:00:03,000\nReal text subtitle\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	bitmap := filepath.Join(root, "bitmap.sup")
	if err := os.WriteFile(bitmap, pgsFixture(), 0o600); err != nil {
		t.Fatal(err)
	}
	source := filepath.Join(root, "movie.mkv")
	// FFmpeg normalizes the SUP demuxer's start_time (first cue at 1s).
	// Restore that offset explicitly so this fixture really displays at 1–3s.
	runFixture(t, "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
		"-itsoffset", "0.2", "-f", "lavfi", "-i", "color=c=blue:size=320x180:rate=25:duration=6",
		"-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=6",
		"-itsoffset", "0.35", "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=48000:duration=5.65",
		"-f", "srt", "-i", text, "-itsoffset", "1", "-f", "sup", "-i", bitmap,
		"-map", "0:v", "-map", "1:a", "-map", "2:a", "-map", "3:s", "-map", "4:s",
		"-c:v", "libx264", "-pix_fmt", "yuv420p", "-threads", "2", "-c:a", "aac", "-c:s", "copy",
		"-metadata:s:a:0", "language=eng", "-metadata:s:a:0", "title=440 Hz",
		"-metadata:s:a:1", "language=rus", "-metadata:s:a:1", "title=880 Hz",
		"-metadata:s:s:0", "language=eng", "-metadata:s:s:1", "title=Bitmap rectangle", source)
	store := filesystem.NewStore(root, filepath.Join(root, "hls"), filepath.Join(root, "core"))
	service, err := catalog.NewService(store, ffmpeg.CatalogAdapter{}, filepath.Join(root, "product"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer service.Close()
	server := httptest.NewServer(NewHandler(service))
	defer server.Close()
	client := server.Client()
	response, err := client.Get(server.URL + "/api/media/details?path=movie.mkv")
	if err != nil {
		t.Fatal(err)
	}
	var details catalog.MediaDetails
	decodeResponse(t, response, &details)
	if len(details.AudioTracks) != 2 || len(details.SubtitleTracks) != 2 || details.Width != 320 || details.Height != 180 || details.Duration < 6 {
		t.Fatalf("metadata: %+v", details)
	}
	response, err = client.Get(server.URL + details.ThumbnailURL)
	if err != nil {
		t.Fatal(err)
	}
	if response.StatusCode != http.StatusOK {
		t.Fatalf("thumbnail HTTP %d", response.StatusCode)
	}
	image, err := jpeg.Decode(response.Body)
	response.Body.Close()
	if err != nil || image.Bounds().Dx() == 0 {
		t.Fatalf("real thumbnail: %v", err)
	}
	textIndex, bitmapIndex := -1, -1
	for _, track := range details.SubtitleTracks {
		if track.Kind == "bitmap" {
			bitmapIndex = track.Index
		} else {
			textIndex = track.Index
		}
	}
	response, err = client.Get(server.URL + "/api/media/subtitles?path=movie.mkv&stream=" + strconv.Itoa(textIndex))
	if err != nil {
		t.Fatal(err)
	}
	vtt, err := io.ReadAll(response.Body)
	response.Body.Close()
	if err != nil || response.StatusCode != http.StatusOK || !bytes.Contains(vtt, []byte("WEBVTT")) || !bytes.Contains(vtt, []byte("Real text subtitle")) {
		t.Fatalf("WebVTT HTTP %d: %s (%v)", response.StatusCode, vtt, err)
	}
	if !bytes.Contains(vtt, []byte("00:01.")) && !bytes.Contains(vtt, []byte("00:00:01.")) {
		t.Fatalf("subtitle cue lost its source offset: %s", vtt)
	}
	first := prepareFixture(t, client, server.URL, details.AudioTracks[0].Index, nil)
	second := prepareFixture(t, client, server.URL, details.AudioTracks[1].Index, nil)
	if first.ID == second.ID {
		t.Fatal("distinct audio selections were conflated")
	}
	repeated := prepareFixture(t, client, server.URL, details.AudioTracks[1].Index, nil)
	if repeated.ID != second.ID {
		t.Fatal("same audio selection did not deduplicate")
	}
	outputPaths := []string{}
	adapter := ffmpeg.CatalogAdapter{}
	sourceProbe, err := adapter.Probe(context.Background(), source)
	if err != nil {
		t.Fatal(err)
	}
	bitmapStart := -1.0
	for _, stream := range sourceProbe.Streams {
		if stream.Index == bitmapIndex {
			bitmapStart = number(stream.StartTime) - sourceProbe.StartSeconds()
		}
	}
	if math.Abs(bitmapStart-1) > 0.075 {
		t.Fatalf("fixture bitmap cue starts at %.3fs, want 1s", bitmapStart)
	}
	for i, job := range []catalog.PreparationJob{first, second} {
		path := filepath.Join(root, fmt.Sprintf("selected-%d.mp4", i))
		response, err := client.Get(server.URL + job.URL)
		if err != nil {
			t.Fatal(err)
		}
		data, err := io.ReadAll(response.Body)
		response.Body.Close()
		if err != nil || response.StatusCode != http.StatusOK {
			t.Fatalf("stream: %d %v", response.StatusCode, err)
		}
		if err := os.WriteFile(path, data, 0o600); err != nil {
			t.Fatal(err)
		}
		outputPaths = append(outputPaths, path)
		probe, err := adapter.Probe(context.Background(), path)
		if err != nil {
			t.Fatal(err)
		}
		video, _ := probe.Video()
		originalVideo, _ := sourceProbe.Video()
		if math.Abs(number(video.StartTime)-(number(originalVideo.StartTime)-sourceProbe.StartSeconds())) > 0.075 {
			t.Fatalf("video offset changed: source=%+v, output=%+v", originalVideo, video)
		}
		if math.Abs(probe.DurationSeconds()-sourceProbe.DurationSeconds()) > 0.3 {
			t.Fatalf("duration changed: %.3f -> %.3f", sourceProbe.DurationSeconds(), probe.DurationSeconds())
		}
		originalAudio := sourceProbe.Streams[details.AudioTracks[i].Index]
		var selectedAudio catalog.Stream
		for _, stream := range probe.Streams {
			if stream.CodecType == "audio" {
				selectedAudio = stream
			}
		}
		if math.Abs(number(selectedAudio.StartTime)-(number(originalAudio.StartTime)-sourceProbe.StartSeconds())) > 0.075 {
			t.Fatalf("selected audio offset changed: source=%+v, output=%+v", originalAudio, selectedAudio)
		}
		frequency := measuredFrequency(t, path)
		expected := float64(440 * (i + 1))
		if math.Abs(frequency-expected) > expected*0.03 {
			t.Fatalf("selected audio is %.1f Hz, want %.1f", frequency, expected)
		}
		rangeRequest, _ := http.NewRequest(http.MethodGet, server.URL+job.URL, nil)
		rangeRequest.Header.Set("Range", "bytes=8-31")
		ranged, err := client.Do(rangeRequest)
		if err != nil {
			t.Fatal(err)
		}
		fragment, _ := io.ReadAll(ranged.Body)
		ranged.Body.Close()
		if ranged.StatusCode != http.StatusPartialContent || len(fragment) != 24 || !bytes.Equal(fragment, data[8:32]) {
			t.Fatalf("range stream: %d %d", ranged.StatusCode, len(fragment))
		}
		head, _ := http.NewRequest(http.MethodHead, server.URL+job.URL, nil)
		headResponse, err := client.Do(head)
		if err != nil {
			t.Fatal(err)
		}
		headResponse.Body.Close()
		if headResponse.StatusCode != http.StatusOK || headResponse.ContentLength != int64(len(data)) {
			t.Fatalf("HEAD: %d %d", headResponse.StatusCode, headResponse.ContentLength)
		}
	}
	if bitmapIndex < 0 {
		t.Fatal("real PGS fixture was not probed as bitmap")
	}
	burned := prepareFixture(t, client, server.URL, details.AudioTracks[1].Index, &bitmapIndex)
	burnedPath, err := service.Rendition(context.Background(), burned.ID)
	if err != nil {
		t.Fatal(err)
	}
	burnedBrightness, originalBrightness := brightness(t, burnedPath), brightness(t, outputPaths[1])
	before, after := brightnessAt(t, burnedPath, "0.5"), brightnessAt(t, burnedPath, "3.5")
	if burnedBrightness < 210 || originalBrightness > 150 || before > 150 || after > 150 {
		t.Fatalf("bitmap subtitle pixels missing or mistimed: before=%.2f during=%.2f after=%.2f original=%.2f", before, burnedBrightness, after, originalBrightness)
	}
	// Even identical-size replacement must never return an earlier source job.
	if err := os.Chtimes(source, time.Now(), time.Now().Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	if _, err := service.Rendition(context.Background(), second.ID); err == nil {
		t.Fatal("changed source retained stale playable rendition")
	}
}

func decodeResponse(t *testing.T, response *http.Response, value interface{}) {
	t.Helper()
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		data, _ := io.ReadAll(response.Body)
		t.Fatalf("HTTP %d: %s", response.StatusCode, data)
	}
	if err := json.NewDecoder(response.Body).Decode(value); err != nil {
		t.Fatal(err)
	}
}

func prepareFixture(t *testing.T, client *http.Client, base string, audio int, subtitle *int) catalog.PreparationJob {
	t.Helper()
	body, _ := json.Marshal(catalog.Selection{Path: "movie.mkv", AudioIndex: &audio, SubtitleIndex: subtitle})
	response, err := client.Post(base+"/api/media/prepare", "application/json", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	var job catalog.PreparationJob
	decodeResponse(t, response, &job)
	deadline := time.Now().Add(90 * time.Second)
	for job.Status != "ready" && job.Status != "failed" && time.Now().Before(deadline) {
		time.Sleep(25 * time.Millisecond)
		response, err = client.Get(base + "/api/media/preparations/" + job.ID)
		if err != nil {
			t.Fatal(err)
		}
		decodeResponse(t, response, &job)
	}
	if job.Status != "ready" {
		t.Fatalf("preparation: %+v", job)
	}
	return job
}

func runFixture(t *testing.T, binary string, args ...string) []byte {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, binary, args...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("%s: %v: %s", binary, err, stderr.String())
	}
	return out
}

func measuredFrequency(t *testing.T, path string) float64 {
	pcm := runFixture(t, "ffmpeg", "-v", "error", "-ss", "2", "-i", path, "-map", "0:a:0", "-t", "1", "-ac", "1", "-ar", "8000", "-f", "s16le", "pipe:1")
	crossings, previous := 0, int16(0)
	for i := 0; i+1 < len(pcm); i += 2 {
		current := int16(binary.LittleEndian.Uint16(pcm[i : i+2]))
		if previous <= 0 && current > 0 {
			crossings++
		}
		previous = current
	}
	return float64(crossings) * 8000 / float64(len(pcm)/2)
}

func brightness(t *testing.T, path string) float64 { return brightnessAt(t, path, "2") }

func brightnessAt(t *testing.T, path, timestamp string) float64 {
	pixels := runFixture(t, "ffmpeg", "-v", "error", "-ss", timestamp, "-i", path, "-frames:v", "1", "-vf", "crop=16:16:44:144", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1")
	total := 0
	for _, pixel := range pixels {
		total += int(pixel)
	}
	return float64(total) / float64(len(pixels))
}

func number(value string) float64 { n, _ := strconv.ParseFloat(strings.TrimSpace(value), 64); return n }

// Construct actual Blu-ray PGS segments, not a fake track or a text-to-bitmap
// conversion FFmpeg does not support. The subtitle is an opaque white rectangle.
func pgsFixture() []byte {
	var out bytes.Buffer
	segment := func(pts uint32, kind byte, data []byte) {
		out.WriteString("PG")
		_ = binary.Write(&out, binary.BigEndian, pts)
		_ = binary.Write(&out, binary.BigEndian, uint32(0))
		out.WriteByte(kind)
		_ = binary.Write(&out, binary.BigEndian, uint16(len(data)))
		out.Write(data)
	}
	composition := func(number uint16, state byte, object bool) []byte {
		var b bytes.Buffer
		_ = binary.Write(&b, binary.BigEndian, uint16(320))
		_ = binary.Write(&b, binary.BigEndian, uint16(180))
		b.WriteByte(0x10)
		_ = binary.Write(&b, binary.BigEndian, number)
		b.Write([]byte{state, 0, 0})
		if object {
			b.Write([]byte{1, 0, 0, 0, 0, 0, 40, 0, 140})
		} else {
			b.WriteByte(0)
		}
		return b.Bytes()
	}
	segment(90000, 0x16, composition(0, 0x80, true))
	segment(90000, 0x17, []byte{1, 0, 0, 40, 0, 140, 0, 64, 0, 24})
	segment(90000, 0x14, []byte{0, 0, 0, 16, 128, 128, 0, 1, 235, 128, 128, 255})
	var rle bytes.Buffer
	for y := 0; y < 24; y++ {
		rle.Write(bytes.Repeat([]byte{1}, 64))
		rle.Write([]byte{0, 0})
	}
	length := rle.Len() + 4
	object := []byte{0, 0, 0, 0xc0, byte(length >> 16), byte(length >> 8), byte(length), 0, 64, 0, 24}
	object = append(object, rle.Bytes()...)
	segment(90000, 0x15, object)
	segment(90000, 0x80, nil)
	segment(270000, 0x16, composition(1, 0, false))
	segment(270000, 0x80, nil)
	return out.Bytes()
}

// Preserve diagnostics on failure too, before t.TempDir removes the source and
// isolated rendition cache. No runtime/library files are copied by this helper.
func preserveFixture(t *testing.T, root, outputDir string) {
	t.Helper()
	err := filepath.Walk(root, func(path string, info os.FileInfo, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if !info.Mode().IsRegular() {
			return nil
		}
		relative, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		destination := filepath.Join(outputDir, relative)
		if err := os.MkdirAll(filepath.Dir(destination), 0o750); err != nil {
			return err
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		return os.WriteFile(destination, data, 0o600)
	})
	if err != nil {
		t.Errorf("preserve media fixture: %v", err)
	}
}
