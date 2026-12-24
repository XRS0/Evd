package catalog

import (
	"context"
	"math"
	"strconv"
)

// Engine produces isolated media derivatives without mutating original or
// incumbent prepared inputs. Composition supplies the concrete implementation.
type Engine interface {
	Probe(context.Context, string) (Probe, error)
	Thumbnail(context.Context, string, string, float64) error
	Subtitles(context.Context, string, string, int) error
	Rendition(context.Context, RenditionPlan, string, func(Progress)) error
}

// Stream preserves absolute source indices and timestamps for track selection.
type Stream struct {
	Index       int    `json:"index"`
	CodecName   string `json:"codec_name"`
	CodecType   string `json:"codec_type"`
	PixelFormat string `json:"pix_fmt"`
	Width       int    `json:"width"`
	Height      int    `json:"height"`
	Channels    int    `json:"channels"`
	StartTime   string `json:"start_time"`
	Duration    string `json:"duration"`
	Disposition struct {
		Default     int `json:"default"`
		AttachedPic int `json:"attached_pic"`
	} `json:"disposition"`
	Tags map[string]string `json:"tags"`
}

type Probe struct {
	Streams []Stream `json:"streams"`
	Format  struct {
		StartTime  string `json:"start_time"`
		Duration   string `json:"duration"`
		FormatName string `json:"format_name"`
	} `json:"format"`
}

func (p Probe) DurationSeconds() float64 { return probeNumber(p.Format.Duration) }
func (p Probe) StartSeconds() float64    { return probeNumber(p.Format.StartTime) }
func (p Probe) Video() (Stream, bool) {
	for _, stream := range p.Streams {
		if stream.CodecType == "video" && stream.Disposition.AttachedPic == 0 {
			return stream, true
		}
	}
	return Stream{}, false
}

func VideoCompatible(stream Stream) bool {
	return stream.CodecName == "h264" && (stream.PixelFormat == "yuv420p" || stream.PixelFormat == "yuvj420p")
}

func BitmapSubtitle(codec string) bool {
	switch codec {
	case "dvd_subtitle", "dvb_subtitle", "hdmv_pgs_subtitle", "xsub":
		return true
	default:
		return false
	}
}

type Progress struct {
	ProcessedSeconds float64
	Speed            *float64
	Finalizing       bool
}

// RenditionPlan keeps every selection on the original container's timeline,
// never normalizing against the chosen audio/subtitle's first packet. A finished
// compatible prepared MP4 may provide video; audio remains from Source.
type RenditionPlan struct {
	Source        string
	VideoSource   string
	VideoIndex    int
	AudioIndex    *int
	AudioCodec    string
	SubtitleIndex *int
	CopyVideo     bool
	MaxBytes      int64
}

func probeNumber(value string) float64 {
	number, err := strconv.ParseFloat(value, 64)
	if err != nil || math.IsNaN(number) || math.IsInf(number, 0) {
		return 0
	}
	return number
}
