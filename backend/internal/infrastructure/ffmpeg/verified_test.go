package ffmpeg

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func verifiedFixture(t *testing.T, audio string, subtitles string) (string, string) {
	t.Helper()
	for _, name := range []string{"ffmpeg", "ffprobe"} {
		if _, err := exec.LookPath(name); err != nil {
			t.Skip(name + " is not installed")
		}
	}
	encoders, err := exec.Command("ffmpeg", "-hide_banner", "-encoders").Output()
	if err != nil {
		t.Fatal(err)
	}
	for _, encoder := range []string{"libx264", "aac", audio, "mov_text"} {
		if !bytes.Contains(encoders, []byte(" "+encoder+" ")) {
			t.Skip("missing encoder " + encoder)
		}
	}
	dir := t.TempDir()
	write := func(name, content string) string {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
		return path
	}
	input := filepath.Join(dir, "проверка.mkv")
	output := write("video.part", "")
	first := write("a.srt", "1\n00:00:00,070 --> 00:00:00,340\nВперёд!\nУра.\n\n2\n00:00:00,710 --> 00:00:01,290\nНовая реплика\n")
	second := write("b.srt", "1\n00:00:00,160 --> 00:00:00,910\nHi!\n")
	chapters := write("chapters.txt", ";FFMETADATA1\ntitle=Заголовок\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=600\ntitle=Начало\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=600\nEND=1500\ntitle=Эпилог\n")
	args := []string{"-v", "error", "-f", "lavfi", "-i", "testsrc2=size=128x72:rate=24000/1001:duration=1.5",
		"-f", "lavfi", "-i", "sine=frequency=550:sample_rate=48000:duration=1.5", "-i", first, "-i", second, "-i", chapters,
		"-map", "0:v", "-map", "1:a", "-map", "1:a", "-map", "2:s", "-map", "3:s", "-map_metadata", "4", "-map_chapters", "4",
		"-c:v", "libx264", "-threads", "1", "-c:s", subtitles, "-metadata:s:v:0", "title=Видео",
		"-metadata:s:a:0", "language=rus", "-metadata:s:a:0", "title=Студия 1", "-metadata:s:a:1", "language=eng", "-metadata:s:a:1", "title=Original",
		"-metadata:s:s:0", "language=rus", "-metadata:s:s:0", "title=Форсированные", "-disposition:s:0", "forced", "-disposition:s:1", "0",
		"-disposition:a:0", "default", "-c:a:0", "ac3", "-b:a:0", "192k", "-ac:a:0", "6", "-c:a:1", audio, "-b:a:1", "192k", "-ac:a:1", "2"}
	if audio == "dca" {
		args = append(args, "-strict", "-2", "-b:a:1", "768k")
		// In total six AC3 tracks, one DTS, two subtitles and chapters.
		// Leave subtitles interleaved to exercise mapping by source index.
		for i := 2; i < 7; i++ {
			args = append(args, "-map", "1:a", fmt.Sprintf("-c:a:%d", i), "ac3", fmt.Sprintf("-metadata:s:a:%d", i), fmt.Sprintf("title=Озвучка %d", i))
		}
	}
	if audio == "aac" {
		args = append(args, "-c:a:0", "aac", "-ac:a:0", "2")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if out, err := exec.CommandContext(ctx, "ffmpeg", append(args, input)...).CombinedOutput(); err != nil {
		t.Fatalf("create fixture: %v: %s", err, out)
	}
	return input, output
}

func TestRemuxVerifiedRoundTrip(t *testing.T) {
	for _, audio := range []string{"ac3", "dca", "aac"} {
		t.Run(audio, func(t *testing.T) {
			input, output := verifiedFixture(t, audio, "copy")
			original, err := os.ReadFile(input)
			if err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			if err := RemuxVerified(ctx, input, output); err != nil {
				t.Fatal(err)
			}
			after, err := os.ReadFile(input)
			if err != nil || !bytes.Equal(original, after) {
				t.Fatal("source changed")
			}
			got, err := verifiedProbe(ctx, output, "mov")
			if err != nil {
				t.Fatal(err)
			}
			if len(got.Chapters) != 2 || got.Chapters[1].Tags.Title != "Эпилог" || got.Streams[0].Codec != "h264" || got.Streams[1].Codec != "aac" {
				t.Fatal("chapters or video/audio order changed")
			}
			offset := 2
			if audio != "aac" {
				offset++
				if got.Streams[2].Codec != "ac3" || got.Streams[2].Channels != 6 || got.Streams[2].Tags.Handler != "Студия 1" {
					t.Fatal("original AC3 missing")
				}
			}
			info, err := (CatalogAdapter{}).Probe(ctx, output)
			if err != nil || len(info.Streams) <= offset || info.Streams[offset].Tags["title"] != "Original" {
				t.Fatalf("catalog lost original audio label: %v", err)
			}
			if got.Streams[offset].Tags.Language != "eng" {
				t.Fatal("original language changed")
			}
			if audio == "dca" {
				if got.Streams[offset].Codec != "dts" {
					t.Fatal("original DTS missing")
				}
				for i := 2; i < 7; i++ {
					offset++
					if got.Streams[offset].Codec != "ac3" || got.Streams[offset].Tags.Handler != fmt.Sprintf("Озвучка %d", i) {
						t.Fatalf("missing original AC3 track %d", i)
					}
				}
			}
			if got.Streams[offset+1].Codec != "mov_text" ||
				got.Streams[offset+1].Disposition["forced"] != 1 || got.Streams[offset+2].Codec != "mov_text" {
				t.Fatal("languages or subtitles changed")
			}
		})
	}
}

func TestRemuxVerifiedRejectsUnsupportedSubtitles(t *testing.T) {
	input, output := verifiedFixture(t, "ac3", "ass")
	err := RemuxVerified(context.Background(), input, output)
	if err == nil || !strings.Contains(err.Error(), "unsupported subtitle") {
		t.Fatalf("expected unsupported subtitle, got %v", err)
	}
	if stat, err := os.Stat(output); err != nil || stat.Size() != 0 {
		t.Fatal("destination should remain empty")
	}
}

func TestRemuxVerifiedRejectsUnsafeFilesAndCancellation(t *testing.T) {
	dir := t.TempDir()
	input := filepath.Join(dir, "input.mkv")
	output := filepath.Join(dir, "temp.part")
	for _, path := range []string{input, output} {
		if err := os.WriteFile(path, []byte("preserve"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	for i, path := range []string{input, output} {
		t.Run(fmt.Sprint(i), func(t *testing.T) {
			if err := RemuxVerified(context.Background(), input, path); err == nil {
				t.Fatal("accepted nonempty destination")
			}
			if data, err := os.ReadFile(path); err != nil || string(data) != "preserve" {
				t.Fatal("existing file changed")
			}
		})
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := RemuxVerified(ctx, input, output); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected cancellation, got %v", err)
	}
}

func TestVerificationRejectsWrongAudioAndChangedSubtitles(t *testing.T) {
	input, output := verifiedFixture(t, "ac3", "copy")
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	before, err := verifiedProbe(ctx, input, "matroska")
	if err != nil {
		t.Fatal(err)
	}
	tracks, err := verifiedPlan(before)
	if err != nil {
		t.Fatal(err)
	}
	if err := verifiedCommand(ctx, "ffmpeg", verifiedArgs(input, output, tracks), nil); err != nil {
		t.Fatal(err)
	}
	after, err := verifiedProbe(ctx, output, "mov")
	if err != nil {
		t.Fatal(err)
	}
	// Both AC3 streams have the same number of packets and the same PTS.
	// Force comparison with the wrong source so only the hashes catch it.
	tracks[2].source = tracks[3].source
	if err := verifyPackets(ctx, input, output, before, after, tracks); err == nil || !strings.Contains(err.Error(), "SHA256 mismatch") {
		t.Fatalf("missed audio replacement: %v", err)
	}
	proofs, err := packetProofs(ctx, input, "matroska", before.Streams, nil)
	if err != nil {
		t.Fatal(err)
	}
	cues := proofs[tracks[4].source.Index].cues
	cues[1].start++
	if err := verifySubtitles(ctx, output, 4, cues); err == nil || !strings.Contains(err.Error(), "timing changed") {
		t.Fatalf("missed 1 ms subtitle shift: %v", err)
	}
	cues[1].start--
	cues[1].hash = cues[0].hash
	if err := verifySubtitles(ctx, output, 4, cues); err == nil || !strings.Contains(err.Error(), "text changed") {
		t.Fatalf("missed subtitle change: %v", err)
	}
}

func TestVerifiedPlanNeverDropsUnsupportedTracks(t *testing.T) {
	video := verifiedStream{Type: "video", Codec: "h264", Width: 128, Height: 72, Pixel: "yuv420p", Extra: "configuration"}
	for _, other := range []verifiedStream{
		{Type: "attachment", Codec: "ttf"},
		{Type: "video", Codec: "mjpeg", Disposition: map[string]int{"attached_pic": 1}},
		{Type: "subtitle", Codec: "hdmv_pgs_subtitle"},
		{Type: "audio", Codec: "truehd"},
		{Type: "video", Codec: "h264", Pixel: "yuv420p10le", Width: 128, Height: 72, Extra: "configuration"},
	} {
		if _, err := verifiedPlan(verifiedMedia{Streams: []verifiedStream{video, other}}); err == nil {
			t.Errorf("accepted unsupported track %+v", other)
		}
	}
}
