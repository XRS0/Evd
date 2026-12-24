package ffmpeg

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"io"
	"math"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

// Keep one timestamp per original packet, not the payloads or ffprobe's full JSON.
// Track interleaving may change in MP4, but packet order within a track must not.
type packetProof struct {
	digest     hash.Hash
	count      int
	start, end int64
	pts        []int32
	cues       []verifiedCue
}

type verifiedCue struct {
	start, end int64
	hash       string
}

type verifiedPacket struct {
	Index    int         `json:"stream_index"`
	PTS      json.Number `json:"pts_time"`
	Duration json.Number `json:"duration_time"`
	Hash     string      `json:"data_hash"`
	Size     int         `json:"size,string"`
}

func verifyPackets(ctx context.Context, input, output string, before, after verifiedMedia, tracks []verifiedTrack) error {
	original, err := packetProofs(ctx, input, "matroska", before.Streams, nil)
	if err != nil {
		return err
	}
	expected := make([]*packetProof, len(after.Streams))
	for i, t := range tracks {
		if !t.browser {
			expected[i] = &original[t.source.Index]
		}
	}
	copied, err := packetProofs(ctx, output, "mov", after.Streams, expected)
	if err != nil {
		return err
	}
	var last int64
	for i, t := range tracks {
		src, got := original[t.source.Index], copied[i]
		if src.count == 0 || got.count == 0 {
			return fmt.Errorf("empty stream %d", i)
		}
		last = max(last, src.end)
		if t.source.Type == "subtitle" {
			if err := verifySubtitles(ctx, output, i, src.cues); err != nil {
				return fmt.Errorf("subtitle %d: %w", i, err)
			}
			continue
		}
		// A new AAC encoder adds priming samples. Allow at most a frame
		// at the boundaries, never skip any original packet checks.
		if math.Abs(float64(got.start-src.start)) > 50 || math.Abs(float64(got.end-src.end)) > 50 {
			return fmt.Errorf("stream %d timing changed", i)
		}
		if !t.browser && (src.count != got.count || !bytes.Equal(src.digest.Sum(nil), got.digest.Sum(nil))) {
			return fmt.Errorf("stream %d packet count or SHA256 mismatch", i)
		}
	}
	if float64(last)+50 < before.Format.Duration*1000 {
		return errors.New("input packets end before declared duration")
	}
	return nil
}

func packetProofs(ctx context.Context, path, format string, streams []verifiedStream, expected []*packetProof) ([]packetProof, error) {
	out := make([]packetProof, len(streams))
	for i := range out {
		out[i].digest = sha256.New()
	}
	args := []string{"-v", "error", "-of", "json", "-show_data_hash", "sha256", "-show_entries",
		"packet=stream_index,pts_time,duration_time,size,data_hash:packet_side_data=", "-protocol_whitelist", "file", "-f", format, "-i", path}
	err := verifiedCommand(ctx, "ffprobe", args, func(r io.Reader) error {
		d := json.NewDecoder(r)
		for _, want := range []any{json.Delim('{'), "packets", json.Delim('[')} {
			if tok, err := d.Token(); err != nil || tok != want {
				return errors.New("missing packet list")
			}
		}
		for total := 0; d.More(); total++ {
			if total >= 8_000_000 {
				return errors.New("packet verification limit exceeded")
			}
			p := verifiedPacket{Index: -1}
			if err := d.Decode(&p); err != nil {
				return fmt.Errorf("read packet: %w", err)
			}
			if p.Index < 0 || p.Index >= len(out) {
				return errors.New("invalid packet stream")
			}
			stream, proof := streams[p.Index], &out[p.Index]
			if stream.Type == "data" || stream.Codec == "mov_text" {
				proof.count++
				continue
			}
			pts, pErr := p.PTS.Float64()
			duration, dErr := p.Duration.Float64()
			if pErr != nil || dErr != nil || math.Abs(pts) > 2_000_000 || duration < 0 || duration > 2_000_000 ||
				p.Size <= 0 || !strings.HasPrefix(p.Hash, "SHA256:") || len(p.Hash) != 71 {
				return fmt.Errorf("unverifiable packet in stream %d", p.Index)
			}
			start, end := int64(math.Round(pts*1000)), int64(math.Round((pts+duration)*1000))
			if proof.count == 0 || start < proof.start {
				proof.start = start
			}
			proof.end = max(proof.end, end)
			if stream.Type == "subtitle" {
				if end <= start || proof.count >= 100_000 {
					return fmt.Errorf("invalid subtitle packet in stream %d", p.Index)
				}
				proof.cues = append(proof.cues, verifiedCue{start, end, p.Hash[7:]})
			} else {
				// The fixed-width SHA256 values also commit to packet boundaries.
				_, _ = io.WriteString(proof.digest, p.Hash)
				if expected == nil {
					proof.pts = append(proof.pts, int32(start))
				} else if src := expected[p.Index]; src != nil {
					if proof.count >= len(src.pts) || math.Abs(float64(start-int64(src.pts[proof.count]))) > 2 {
						return fmt.Errorf("stream %d timestamp changed at packet %d", p.Index, proof.count)
					}
				}
			}
			proof.count++
		}
		for _, want := range []json.Delim{']', '}'} {
			if tok, err := d.Token(); err != nil || tok != want {
				return errors.New("incomplete packet list")
			}
		}
		return nil
	})
	return out, err
}

var subtitleMarkup = regexp.MustCompile(`<[/!a-zA-Z]|\{\\|\\[Nnh]`)

// Decode mov_text back to SRT and compare every timestamp and text with the
// *original* Matroska packet, not with a second potentially lossy conversion.
func verifySubtitles(ctx context.Context, path string, index int, cues []verifiedCue) error {
	args := []string{"-v", "error", "-nostdin", "-xerror", "-copyts", "-protocol_whitelist", "file", "-f", "mov", "-i", path,
		"-map", "0:" + strconv.Itoa(index), "-c:s", "srt", "-f", "srt", "pipe:1"}
	return verifiedCommand(ctx, "ffmpeg", args, func(r io.Reader) error {
		const limit = 16 << 20
		data, err := io.ReadAll(io.LimitReader(r, limit+1))
		if err != nil {
			return err
		}
		if len(data) > limit || !utf8.Valid(data) || bytes.IndexByte(data, 0) >= 0 || subtitleMarkup.Match(data) {
			return errors.New("unsupported subtitle content")
		}
		srt := strings.ReplaceAll(string(data), "\r\n", "\n")
		for i, cue := range cues {
			header := fmt.Sprintf("%d\n%s --> %s\n", i+1, srtTime(cue.start), srtTime(cue.end))
			if !strings.HasPrefix(srt, header) {
				return fmt.Errorf("cue %d timing changed", i+1)
			}
			body, rest, ok := strings.Cut(srt[len(header):], "\n\n")
			if !ok || body == "" || (!matchesSubtitle(body, cue.hash) && !matchesSubtitle(strings.ReplaceAll(body, "\n", "\r\n"), cue.hash)) {
				return fmt.Errorf("cue %d text changed", i+1)
			}
			srt = rest
		}
		if srt != "" {
			return errors.New("unexpected subtitle cues")
		}
		return nil
	})
}

func matchesSubtitle(body, expected string) bool {
	sum := sha256.Sum256([]byte(body))
	return hex.EncodeToString(sum[:]) == expected
}

func srtTime(ms int64) string {
	return fmt.Sprintf("%02d:%02d:%02d,%03d", ms/3600000, ms/60000%60, ms/1000%60, ms%1000)
}
