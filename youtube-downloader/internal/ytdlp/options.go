package ytdlp

import (
	"context"
	"encoding/json"
	"io"
	"math"
	"net"
	"os/exec"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"evd-youtube-downloader/internal/jobs"
)

type format struct {
	ID                            string `json:"format_id"`
	Ext, Vcodec, Acodec, Language string
	Width, Height                 int
	FPS, ABR                      float64
	Filesize                      int64
	Estimate                      int64   `json:"filesize_approx"`
	Note                          string  `json:"format_note"`
	Preference                    float64 `json:"language_preference"`
	DRM                           bool    `json:"has_drm"`
}

type metadata struct {
	ID, Title, Availability, Language string
	Duration                          float64
	Live                              string `json:"live_status"`
	IsLive                            bool   `json:"is_live"`
	Formats                           []format
	Subtitles                         map[string][]struct{ Ext string }
}

type manifest struct {
	options jobs.Options
	video   map[int]string
	audio   map[string]string
	raw     []byte
}

var safeID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,48}$`)

func (f format) size() int64 {
	if f.Filesize > 0 {
		return f.Filesize
	}
	return max(0, f.Estimate)
}

// Never pass client-provided format expressions to yt-dlp. Resolve choices
// against the same private metadata that supplied the preview.
func parseManifest(raw []byte, source string, port int) (*manifest, error) {
	var m metadata
	if json.Unmarshal(raw, &m) != nil || m.ID == "" || !strings.HasSuffix(source, "?v="+m.ID) || strings.TrimSpace(m.Title) == "" {
		return nil, errMetadata
	}
	if m.IsLive || (m.Live != "" && m.Live != "not_live" && m.Live != "was_live") {
		return nil, errLive
	}
	if m.Availability != "" && m.Availability != "public" && m.Availability != "unlisted" {
		return nil, errRestricted
	}
	p := &manifest{raw: raw, video: map[int]string{}, audio: map[string]string{}}
	o := jobs.Options{Title: m.Title, Duration: int(m.Duration), Port: port, Audio: []jobs.Audio{}, Subtitles: []string{}}
	// yt-dlp orders formats from least to most preferred. Offer the best
	// compatible encoding of each track, including alternate languages.
	type trackKey struct {
		language, note string
		drc            bool
	}
	tracks := map[trackKey]format{}
	names := map[string]string{}
	multiple := map[string]bool{}
	for _, f := range m.Formats {
		if f.DRM || !safeID.MatchString(f.ID) || f.Vcodec != "none" || f.Ext != "m4a" || !strings.HasPrefix(f.Acodec, "mp4a") {
			continue
		}
		language := f.Language
		if !safeID.MatchString(language) {
			language = "und"
		}
		note := strings.TrimSpace(strings.Split(f.Note, ",")[0])
		switch strings.ToLower(note) {
		case "low", "medium", "high", "drc":
			note = ""
		}
		drc := strings.Contains(f.ID, "drc") || strings.Contains(f.Note, "DRC")
		f.Language = language
		f.Note = strings.TrimSpace(strings.ReplaceAll(note, "DRC", ""))
		key := trackKey{language, f.Note, drc}
		if name, exists := names[language]; exists && name != f.Note {
			multiple[language] = true
		}
		names[language] = f.Note
		tracks[key] = f
	}
	best := map[string]format{}
	for key, f := range tracks {
		k := key.language
		// Distinct named tracks can share a language and bitrate.
		if multiple[k] {
			k += "-" + f.ID
		}
		if key.drc {
			k += "-drc"
			f.Note = strings.TrimSpace(f.Note + " DRC")
		}
		best[k] = f
		p.audio[k] = f.ID
		o.Audio = append(o.Audio, jobs.Audio{ID: k, Language: f.Language, Label: f.Note, Bitrate: int(math.Round(f.ABR)), Bytes: f.size()})
	}
	sort.Slice(o.Audio, func(i, j int) bool {
		a, b := o.Audio[i].ID, o.Audio[j].ID
		if best[a].Preference != best[b].Preference {
			return best[a].Preference > best[b].Preference
		}
		if (best[a].Language == m.Language) != (best[b].Language == m.Language) {
			return best[a].Language == m.Language
		}
		if strings.HasSuffix(a, "-drc") != strings.HasSuffix(b, "-drc") {
			return strings.HasSuffix(b, "-drc")
		}
		return a < b
	})
	qualities := map[int]jobs.Quality{}
	for _, f := range m.Formats {
		if f.DRM || !safeID.MatchString(f.ID) || f.Ext != "mp4" || !strings.HasPrefix(f.Vcodec, "avc1") || f.Height < 1 {
			continue
		}
		height := f.Height
		if f.Width > 0 {
			height = min(height, f.Width)
		}
		if height > 1080 {
			continue
		}
		combined := strings.HasPrefix(f.Acodec, "mp4a")
		if !combined && (f.Acodec != "none" || len(o.Audio) == 0) {
			continue
		}
		if prev, ok := qualities[height]; ok && combined && !prev.Combined {
			continue
		}
		qualities[height] = jobs.Quality{Height: height, FPS: int(math.Round(f.FPS)), Bytes: f.size(), Combined: combined}
		p.video[height] = f.ID
	}
	for _, q := range qualities {
		o.Qualities = append(o.Qualities, q)
	}
	if len(qualities) == 0 {
		return nil, errFormats
	}
	sort.Slice(o.Qualities, func(i, j int) bool { return o.Qualities[i].Height > o.Qualities[j].Height })
	for code, tracks := range m.Subtitles {
		if code == "live_chat" || !safeID.MatchString(code) {
			continue
		}
		for _, track := range tracks {
			if track.Ext == "vtt" {
				o.Subtitles = append(o.Subtitles, code)
				break
			}
		}
	}
	sort.Strings(o.Subtitles)
	p.options = o
	return p, nil
}

func (p *manifest) selection(r jobs.Request) (string, string, error) {
	var q jobs.Quality
	for _, candidate := range p.options.Qualities {
		if r.Quality == 0 || candidate.Height == r.Quality {
			q = candidate
			break
		}
	}
	if q.Height == 0 || (q.Combined && r.Audio != "") {
		return "", "", jobs.ErrSelection
	}
	selector := p.video[q.Height]
	label := strconv.Itoa(q.Height) + "p"
	if !q.Combined {
		track := r.Audio
		if track == "" {
			track = p.options.Audio[0].ID
		}
		id, ok := p.audio[track]
		if !ok {
			return "", "", jobs.ErrSelection
		}
		selector += "+" + id
		if track != "und" {
			if len(track) > 48 {
				track = id
			}
			label += " " + track
		}
	}
	if r.Subtitle != "" {
		i := sort.SearchStrings(p.options.Subtitles, r.Subtitle)
		if i == len(p.options.Subtitles) || p.options.Subtitles[i] != r.Subtitle {
			return "", "", jobs.ErrSelection
		}
		label += " sub-" + r.Subtitle
	}
	if r.Quality == 0 && r.Audio == "" && r.Subtitle == "" {
		return selector, "", nil
	}
	return selector, " [" + label + "]", nil
}

var (
	errCheck      = jobs.PublicError("YouTube просит подтвердить вход. Повторите позже или загрузите готовый файл с устройства.")
	errRestricted = jobs.PublicError("Видео требует входа, недоступно или имеет ограничение доступа. Выберите открытый ролик.")
	errLive       = jobs.PublicError("Прямые эфиры и премьеры не поддерживаются. Дождитесь публикации записи.")
	errFormats    = jobs.PublicError("Сейчас нет доступного MP4 с совместимым звуком. Обновите список или загрузите файл с устройства.")
	errNetwork    = jobs.PublicError("Не удалось подключиться к YouTube. Проверьте выбранный порт VPN и повторите попытку.")
	errLimit      = jobs.PublicError("YouTube временно ограничил запросы. Повторите попытку позже.")
	errMetadata   = jobs.PublicError("Не удалось получить данные ролика. Проверьте ссылку и повторите попытку.")
	errSave       = jobs.PublicError("Не удалось сохранить MP4. Проверьте свободное место на сервере.")
	errExpired    = jobs.PublicError("Ссылки на дорожки устарели. Обновите список и повторите попытку.")
)

func failure(detail string) error {
	s := strings.ToLower(detail)
	switch {
	case strings.Contains(s, "not a bot"):
		return errCheck
	case strings.Contains(s, "429") && strings.Contains(s, "http"), strings.Contains(s, "too many requests"):
		return errLimit
	case strings.Contains(s, "private video"), strings.Contains(s, "members-only"), strings.Contains(s, "age-restricted"), strings.Contains(s, "sign in"), strings.Contains(s, "video is unavailable"), strings.Contains(s, "video unavailable"), strings.Contains(s, "not available in your country"):
		return errRestricted
	case strings.Contains(s, "live event"), strings.Contains(s, "premieres in"):
		return errLive
	case strings.Contains(s, "no space left"), strings.Contains(s, "permission denied"):
		return errSave
	case strings.Contains(s, "http error 403"), strings.Contains(s, "http error 410"):
		return errExpired
	case strings.Contains(s, "requested format"), strings.Contains(s, "no video formats"):
		return errFormats
	case strings.Contains(s, "timed out"), strings.Contains(s, "connection"), strings.Contains(s, "proxy"), strings.Contains(s, "unable to download"), strings.Contains(s, "http error 5"):
		return errNetwork
	}
	return errMetadata
}

// Signed media URLs stay in memory for a short time and never leave the
// downloader. Each cached item belongs to exactly one video and proxy.
type cached struct {
	key     string
	expires time.Time
	data    *manifest
}
type previewCache struct {
	mu      sync.Mutex
	entries []cached
	loading map[string]chan struct{}
}

func (d *Downloader) Inspect(ctx context.Context, source string) (jobs.Options, error) {
	data, err := d.preview(ctx, source)
	if err != nil {
		return jobs.Options{}, err
	}
	return data.options, nil
}

func (d *Downloader) forget(source string) {
	c := d.cache
	key := d.proxyAddress + " " + source
	c.mu.Lock()
	defer c.mu.Unlock()
	for i, e := range c.entries {
		if e.key == key {
			c.entries[i] = cached{}
		}
	}
}

func (d *Downloader) preview(parent context.Context, source string) (*manifest, error) {
	ctx, cancel := context.WithTimeout(parent, 42*time.Second)
	defer cancel()
	c := d.cache
	key := d.proxyAddress + " " + source
	for {
		c.mu.Lock()
		for i, e := range c.entries {
			if time.Now().After(e.expires) {
				c.entries[i] = cached{}
				continue
			}
			if key == e.key {
				c.mu.Unlock()
				return e.data, nil
			}
		}
		if pending := c.loading[key]; pending != nil {
			c.mu.Unlock()
			select {
			case <-ctx.Done():
				return nil, errNetwork
			case <-pending:
				continue
			}
		}
		if len(c.loading) >= 2 {
			c.mu.Unlock()
			return nil, jobs.ErrBusy
		}
		done := make(chan struct{})
		c.loading[key] = done
		c.mu.Unlock()
		data, err := d.extract(ctx, source, "default")
		if err == errNetwork || err == errFormats || err == errCheck || err == errMetadata {
			// One delayed retry on the SAME configured route. No account cookies,
			// IP rotation or retries for restricted content or rate limits.
			select {
			case <-ctx.Done():
				err = errNetwork
			case <-time.After(2 * time.Second):
				data, err = d.extract(ctx, source, "default,mweb")
			}
		}
		c.mu.Lock()
		if err == nil {
			if len(c.entries) >= 6 {
				c.entries[0] = cached{}
				c.entries = c.entries[1:]
			}
			c.entries = append(c.entries, cached{key, time.Now().Add(4 * time.Minute), data})
		}
		delete(c.loading, key)
		close(done)
		c.mu.Unlock()
		return data, err
	}
}

func (d *Downloader) commonArgs() []string {
	return []string{"--ignore-config", "--no-playlist", "--no-color", "--proxy", "socks5h://" + d.proxyAddress,
		"--extractor-args", "youtubepot-bgutilhttp:base_url=" + d.potProviderURL,
		"--socket-timeout", "10", "--extractor-retries", "1", "--retries", "3", "--fragment-retries", "3", "--retry-sleep", "http:exp=1:5"}
}

// Retain the final diagnostic without accumulating arbitrary subprocess output.
type errorTail []byte

func (b *errorTail) Write(p []byte) (int, error) {
	const limit = 8192
	n := len(p)
	if n >= limit {
		*b = append((*b)[:0], p[n-limit:]...)
	} else {
		*b = append((*b)[max(0, len(*b)+n-limit):], p...)
	}
	return n, nil
}

func (d *Downloader) extract(ctx context.Context, source, clients string) (*manifest, error) {
	ctx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	args := append(d.commonArgs(), "--extractor-args", "youtube:player_client="+clients, "--simulate", "--dump-single-json", "--", source)
	cmd := exec.CommandContext(ctx, d.binary, args...)
	cmd.WaitDelay = 2 * time.Second
	var stderr errorTail
	cmd.Stderr = &stderr
	stdout, err := cmd.StdoutPipe()
	if err != nil || cmd.Start() != nil {
		return nil, jobs.ErrUnavailable
	}
	const limit = 6 << 20
	data, err := io.ReadAll(io.LimitReader(stdout, limit+1))
	if err != nil || len(data) > limit {
		cancel()
	}
	waitErr := cmd.Wait()
	if ctx.Err() != nil {
		return nil, errNetwork
	}
	if waitErr != nil {
		return nil, failure(string(stderr))
	}
	_, port, _ := net.SplitHostPort(d.proxyAddress)
	n, _ := strconv.Atoi(port)
	return parseManifest(data, source, n)
}
