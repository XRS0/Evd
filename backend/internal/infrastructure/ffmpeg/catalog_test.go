package ffmpeg

import (
	"strings"
	"testing"

	"evd/internal/application/catalog"
)

func catalogOption(args []string, flag string) string {
	for index, value := range args {
		if value == flag && index+1 < len(args) {
			return args[index+1]
		}
	}
	return ""
}

func TestCatalogRenditionCopiesCompatibleVideoAndSelectedAAC(t *testing.T) {
	audio := 5
	args := catalogRenditionArgs(catalog.RenditionPlan{Source: "/original.mkv", VideoIndex: 2, AudioIndex: &audio, AudioCodec: "aac", CopyVideo: true}, "/isolated.mp4")
	joined := strings.Join(args, " ")
	if !strings.Contains(joined, "-map 0:2") || !strings.Contains(joined, "-map 0:5") || catalogOption(args, "-c:v") != "copy" || catalogOption(args, "-c:a") != "copy" {
		t.Fatalf("unnecessary conversion or wrong mapping: %s", joined)
	}
	if !strings.Contains(joined, "-copyts -start_at_zero") || catalogOption(args, "-avoid_negative_ts") != "disabled" || strings.Contains(joined, "-shortest") {
		t.Fatalf("source timeline is not preserved: %s", joined)
	}
	if catalogOption(args, "-movflags") != "+faststart" {
		t.Fatal("rendition is not a seekable finalized MP4")
	}
}

func TestCatalogPreparedVideoStillMapsOriginalAudio(t *testing.T) {
	audio := 7
	args := catalogRenditionArgs(catalog.RenditionPlan{Source: "/source.mkv", VideoSource: "/read-only/core.mp4", VideoIndex: 0, AudioIndex: &audio, AudioCodec: "ac3", CopyVideo: true}, "/product.mp4")
	joined := strings.Join(args, " ")
	if !strings.Contains(joined, "-i /source.mkv -i /read-only/core.mp4") || !strings.Contains(joined, "-map 1:v:0") || !strings.Contains(joined, "-map 0:7") || catalogOption(args, "-c:v") != "copy" || catalogOption(args, "-c:a") != "aac" {
		t.Fatalf("prepared reuse lost source audio selection: %s", joined)
	}
}

func TestCatalogBitmapSubtitleUsesActualOverlay(t *testing.T) {
	audio, subtitle := 1, 4
	args := catalogRenditionArgs(catalog.RenditionPlan{Source: "/movie.mkv", VideoIndex: 0, AudioIndex: &audio, SubtitleIndex: &subtitle, CopyVideo: true}, "/burned.mp4")
	if !strings.Contains(catalogOption(args, "-filter_complex"), "[0:0][0:4]overlay=") || catalogOption(args, "-c:v") != "libx264" || catalogOption(args, "-fps_mode:v") != "passthrough" {
		t.Fatalf("bitmap subtitle was not burned on the source timeline: %s", strings.Join(args, " "))
	}
}

func TestCatalogCompatibleVideoRejectsTenBitAndAttachments(t *testing.T) {
	if catalog.VideoCompatible(catalog.Stream{CodecName: "h264", PixelFormat: "yuv420p10le"}) {
		t.Fatal("10-bit H.264 cannot be promised as broadly browser compatible")
	}
	attached := catalog.Stream{Index: 0, CodecType: "video"}
	attached.Disposition.AttachedPic = 1
	probe := catalog.Probe{Streams: []catalog.Stream{attached, {Index: 3, CodecType: "video", CodecName: "h264"}}}
	video, found := probe.Video()
	if !found || video.Index != 3 {
		t.Fatalf("cover art was mistaken for playable video: %+v", video)
	}
}
