package ytdlp

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"evd-youtube-downloader/internal/jobs"
)

const sampleURL = "https://www.youtube.com/watch?v=abc12345678"
const sample = `{
 "id":"abc12345678","title":"Example","duration":42.7,"language":"ru","availability":"public",
 "formats":[
  {"format_id":"18","height":360,"ext":"mp4","vcodec":"avc1","acodec":"mp4a"},
  {"format_id":"140-drc","ext":"m4a","vcodec":"none","acodec":"mp4a","language":"ru","format_note":"medium, DRC"},
  {"format_id":"139","ext":"m4a","vcodec":"none","acodec":"mp4a","language":"ru","format_note":"low"},
  {"format_id":"140","ext":"m4a","vcodec":"none","acodec":"mp4a","language":"ru","format_note":"medium","abr":127.8},
  {"format_id":"140-1","ext":"m4a","vcodec":"none","acodec":"mp4a","language":"en","format_note":"English, medium"},
  {"format_id":"140-2","ext":"m4a","vcodec":"none","acodec":"mp4a","language":"en","format_note":"Description, medium"},
  {"format_id":"137","width":1080,"height":1920,"fps":59.94,"ext":"mp4","vcodec":"avc1.64","acodec":"none","url":"secret"},
  {"format_id":"133","height":240,"ext":"mp4","vcodec":"avc1","acodec":"none","has_drm":true},
  {"format_id":"bad+1","height":360,"ext":"mp4","vcodec":"avc1","acodec":"none"},
  {"format_id":"313","height":2160,"ext":"webm","vcodec":"vp9","acodec":"none"}
 ],
 "subtitles":{"en":[{"ext":"vtt"}],"live_chat":[{"ext":"vtt"}],"all.*":[{"ext":"vtt"}],"fr":[{"ext":"json3"}]},
 "automatic_captions":{"ru":[{"ext":"vtt"}]}
}`

func TestPreviewAndSelection(t *testing.T) {
	m, err := parseManifest([]byte(sample), sampleURL, 1081)
	if err != nil {
		t.Fatal(err)
	}
	o := m.options
	if len(o.Qualities) != 2 || o.Qualities[0].Height != 1080 || o.Qualities[0].FPS != 60 || !o.Qualities[1].Combined || len(o.Audio) != 4 || o.Audio[0].ID != "ru" || o.Audio[0].Bitrate != 128 || strings.Join(o.Subtitles, ",") != "en" {
		t.Fatalf("%+v", o)
	}
	data, _ := json.Marshal(o)
	if strings.Contains(string(data), "secret") {
		t.Fatal("exposed URL")
	}
	for _, tc := range []struct {
		r        jobs.Request
		expected string
	}{
		{jobs.Request{}, "137+140"}, {jobs.Request{Quality: 360}, "18"}, {jobs.Request{Audio: "ru-drc", Subtitle: "en"}, "137+140-drc"}, {jobs.Request{Audio: "en-140-2"}, "137+140-2"},
		{jobs.Request{Quality: 360, Audio: "ru"}, ""}, {jobs.Request{Quality: 240}, ""}, {jobs.Request{Audio: "best/evil"}, ""}, {jobs.Request{Subtitle: ".*"}, ""},
	} {
		got, label, err := m.selection(tc.r)
		if got != tc.expected || (tc.expected == "") != errors.Is(err, jobs.ErrSelection) || (tc.r.Subtitle == "en" && !strings.Contains(label, "sub-en")) {
			t.Fatalf("%+v yielded %s %s %v", tc, got, label, err)
		}
	}
}
func TestPreviewRejectsInvalidOrRestrictedMetadata(t *testing.T) {
	for field, want := range map[string]error{`"is_live":true`: errLive, `"availability":"private"`: errRestricted, `"id":"zzzzzzzzzzz"`: errMetadata, `"formats":[]`: errFormats} {
		_, err := parseManifest([]byte(strings.TrimSuffix(sample, "}")+","+field+"}"), sampleURL, 1081)
		if !errors.Is(err, want) {
			t.Errorf("%s: %v", field, err)
		}
	}
	for detail, want := range map[string]error{"Sign in to confirm you’re not a bot --cookies secret": errCheck, "HTTP Error 429: too many requests": errLimit, "private video": errRestricted, "HTTP Error 403": errExpired} {
		if failure(detail) != want {
			t.Error(detail)
		}
	}
}

func TestPreviewCacheIsolatedByPort(t *testing.T) {
	dir := t.TempDir()
	binary := filepath.Join(dir, "extract")
	err := os.WriteFile(binary, []byte("#!/bin/sh\necho x >> \"$0.calls\"\ncat <<'EOF'\n"+sample+"\nEOF\n"), 0700)
	if err != nil {
		t.Fatal(err)
	}
	base, err := NewDownloader(binary, "socks5h://router:1081", "http://provider")
	if err != nil {
		t.Fatal(err)
	}
	s, err := NewProxySelector(base, "1081,1082", "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.ForPort(9999); !errors.Is(err, ErrProxyPort) {
		t.Fatal(err)
	}
	inspect := func(port int) {
		d, err := s.ForPort(port)
		if err != nil {
			t.Error(err)
			return
		}
		o, err := d.Inspect(context.Background(), sampleURL)
		if err != nil || o.Port != port {
			t.Errorf("port %d: %v", o.Port, err)
		}
	}
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); inspect(1081) }()
	}
	wg.Wait()
	inspect(1082)
	inspect(1081)
	base.cache.entries[0].expires = time.Now().Add(-time.Minute)
	inspect(1081)
	calls, err := os.ReadFile(binary + ".calls")
	if err != nil || strings.Count(string(calls), "x") != 3 || s.Settings().Port != 1081 {
		t.Fatalf("calls: %q, %v", calls, err)
	}
}

func TestProgressAndVerify(t *testing.T) {
	for line, want := range map[string]int{"137=100%": 90, "140= 50%": 95, "140=100%": 100} {
		if p, ok := parseProgress(progressPrefix+line, "137+140"); !ok || p != want {
			t.Errorf("%q: %d", line, p)
		}
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "ffprobe"), []byte(`#!/bin/sh
echo '{"streams":[{"codec_name":"h264","width":1280,"height":720},{"codec_name":"aac"}]}'
`), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir)
	for _, tc := range []struct {
		r     jobs.Request
		valid bool
	}{{jobs.Request{Quality: 720}, true}, {jobs.Request{Quality: 1080}, false}, {jobs.Request{Subtitle: "en"}, false}} {
		if (verifyMP4(context.Background(), "sample.mp4", tc.r) == nil) != tc.valid {
			t.Errorf("%+v", tc)
		}
	}
}
