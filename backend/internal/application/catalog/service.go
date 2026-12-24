package catalog

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	maxRecords                 = 256
	maxPending                 = 128
	defaultCacheBytes    int64 = 14 << 30
	defaultArtifactBytes int64 = 8 << 30
)

type source struct {
	rel         string
	full        string
	fingerprint string
	probe       Probe
	details     MediaDetails
}

type probeCall struct {
	done    chan struct{}
	source  source
	err     error
	created time.Time
}

type fileCall struct {
	done chan struct{}
	err  error
}

type jobRecord struct {
	job       PreparationJob
	source    source
	selection Selection
	created   time.Time
}

// Service bounds both process concurrency and cache growth independently of core jobs.
type Service struct {
	store          PathStore
	cacheDir       string
	logger         *log.Logger
	engine         Engine
	ctx            context.Context
	cancel         context.CancelFunc
	slots          chan struct{}
	renditionSlots chan struct{}
	probeSlots     chan struct{}
	mu             sync.Mutex
	probes         map[string]*probeCall
	files          map[string]*fileCall
	jobs           map[string]*jobRecord
	cacheMu        sync.Mutex
	limits         cacheLimits
	availableBytes func(string) (int64, error)
	stages         map[string]int64
	activeFiles    map[string]int
}

// NewService only creates an isolated versioned product cache. It never changes
// source/prepared roots, core markers, or incumbent conversion state.
func NewService(store PathStore, engine Engine, cacheDir string, logger *log.Logger) (*Service, error) {
	if store == nil || engine == nil || cacheDir == "" {
		return nil, fmt.Errorf("catalogue requires a path store, media engine and writable cache directory")
	}
	limits, err := readCacheLimits()
	if err != nil {
		return nil, err
	}
	root, err := filepath.Abs(filepath.Join(cacheDir, "catalog-v1"))
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(root, 0o750); err != nil {
		return nil, err
	}
	if logger == nil {
		logger = log.New(io.Discard, "", 0)
	}
	ctx, cancel := context.WithCancel(context.Background())
	s := &Service{store: store, cacheDir: root, logger: logger, engine: engine, ctx: ctx, cancel: cancel,
		slots: make(chan struct{}, 2), renditionSlots: make(chan struct{}, 1), probeSlots: make(chan struct{}, 2),
		probes: make(map[string]*probeCall), files: make(map[string]*fileCall), jobs: make(map[string]*jobRecord),
		limits: limits, availableBytes: filesystemAvailableBytes, stages: make(map[string]int64), activeFiles: make(map[string]int)}
	if err := s.pruneCache(""); err != nil {
		cancel()
		return nil, err
	}
	return s, nil
}

// Close cancels only this product service's own work.
func (s *Service) Close() { s.cancel() }

func (s *Service) Details(ctx context.Context, raw string) (MediaDetails, error) {
	src, err := s.inspect(ctx, raw)
	return src.details, err
}

func (s *Service) resolve(raw string) (source, error) {
	rel, full, err := s.store.ResolveVideoPath(raw)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return source{}, fmt.Errorf("%w: %s", ErrNotFound, raw)
		}
		return source{}, fmt.Errorf("%w: %v", ErrInvalid, err)
	}
	fingerprint, err := sourceFingerprint(full)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return source{}, ErrNotFound
		}
		return source{}, err
	}
	return source{rel: rel, full: full, fingerprint: fingerprint}, nil
}

// Fingerprints include the source path, inode/change time where available,
// nanosecond modification time, size and samples across a large movie. Atime
// is deliberately excluded: merely reading a source must not invalidate it.
func sourceFingerprint(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	before, err := f.Stat()
	if err != nil {
		return "", err
	}
	if !before.Mode().IsRegular() {
		return "", fmt.Errorf("%w: source is not a regular file", ErrInvalid)
	}
	h := sha256.New()
	_, _ = fmt.Fprintf(h, "catalog-v1\x00%s\x00%d\x00%d\x00%s", path, before.Size(), before.ModTime().UnixNano(), sourceIdentity(before))
	buf := make([]byte, 64*1024)
	for _, offset := range []int64{0, before.Size() / 2, max64(0, before.Size()-int64(len(buf)))} {
		n, readErr := f.ReadAt(buf, offset)
		if readErr != nil && !errors.Is(readErr, io.EOF) {
			return "", readErr
		}
		_, _ = h.Write(buf[:n])
	}
	after, err := f.Stat()
	if err != nil {
		return "", err
	}
	if before.Size() != after.Size() || !before.ModTime().Equal(after.ModTime()) || sourceIdentity(before) != sourceIdentity(after) {
		return "", ErrSourceChanged
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// Darwin and Linux expose different change-time field names. Reflection here
// keeps this read-only adapter portable without depending on either syscall ABI.
func sourceIdentity(info os.FileInfo) string {
	value := reflect.ValueOf(info.Sys())
	if value.Kind() == reflect.Ptr && !value.IsNil() {
		value = value.Elem()
	}
	if !value.IsValid() || value.Kind() != reflect.Struct {
		return ""
	}
	var identity string
	for _, name := range []string{"Dev", "Ino", "Ctim", "Ctimespec"} {
		field := value.FieldByName(name)
		if field.IsValid() && field.CanInterface() {
			identity += fmt.Sprintf("%s=%v;", name, field.Interface())
		}
	}
	return identity
}

func max64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}

func (s *Service) inspect(ctx context.Context, raw string) (source, error) {
	src, err := s.resolve(raw)
	if err != nil {
		return source{}, err
	}
	return s.inspectResolved(ctx, src)
}

func (s *Service) inspectResolved(ctx context.Context, src source) (source, error) {
	s.mu.Lock()
	call, found := s.probes[src.fingerprint]
	if !found {
		if len(s.probes) >= maxRecords {
			var oldestKey string
			var oldest time.Time
			for key, p := range s.probes {
				select {
				case <-p.done:
					if oldestKey == "" || p.created.Before(oldest) {
						oldestKey, oldest = key, p.created
					}
				default:
				}
			}
			if oldestKey == "" {
				s.mu.Unlock()
				return source{}, ErrBusy
			}
			delete(s.probes, oldestKey)
		}
		call = &probeCall{done: make(chan struct{}), created: time.Now()}
		s.probes[src.fingerprint] = call
		go s.probeSource(src, call)
	}
	s.mu.Unlock()
	select {
	case <-ctx.Done():
		return source{}, ctx.Err()
	case <-s.ctx.Done():
		return source{}, s.ctx.Err()
	case <-call.done:
		return call.source, call.err
	}
}

func (s *Service) probeSource(src source, call *probeCall) {
	ctx, cancel := context.WithTimeout(s.ctx, 30*time.Second)
	defer cancel()
	if err := acquire(ctx, s.probeSlots); err != nil {
		call.err = err
	} else {
		src.probe, call.err = s.engine.Probe(ctx, src.full)
		<-s.probeSlots
	}
	if call.err == nil {
		video, ok := src.probe.Video()
		if !ok {
			call.err = fmt.Errorf("%w: source has no playable video stream", ErrInvalid)
		} else {
			src.details = MediaDetails{Path: src.rel, Duration: src.probe.DurationSeconds(), Width: video.Width, Height: video.Height,
				VideoCodec: video.CodecName, AudioTracks: []AudioTrack{}, SubtitleTracks: []SubtitleTrack{},
				ThumbnailURL: "/api/media/thumbnail?path=" + url.QueryEscape(src.rel)}
			for _, stream := range src.probe.Streams {
				switch stream.CodecType {
				case "audio":
					src.details.AudioTracks = append(src.details.AudioTracks, AudioTrack{Index: stream.Index, Language: stream.Tags["language"], Title: stream.Tags["title"], Codec: stream.CodecName, Channels: stream.Channels, IsDefault: stream.Disposition.Default != 0})
				case "subtitle":
					kind := "text"
					if BitmapSubtitle(stream.CodecName) {
						kind = "bitmap"
					}
					src.details.SubtitleTracks = append(src.details.SubtitleTracks, SubtitleTrack{Index: stream.Index, Language: stream.Tags["language"], Title: stream.Tags["title"], Codec: stream.CodecName, IsDefault: stream.Disposition.Default != 0, Kind: kind})
				}
			}
		}
	}
	call.source = src
	s.mu.Lock()
	if call.err != nil {
		delete(s.probes, src.fingerprint)
	}
	close(call.done)
	s.mu.Unlock()
}

func acquire(ctx context.Context, slots chan struct{}) error {
	select {
	case slots <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (s *Service) Thumbnail(ctx context.Context, raw string) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if err := s.ctx.Err(); err != nil {
		return "", err
	}
	src, err := s.resolve(raw)
	if err != nil {
		return "", err
	}
	path := filepath.Join(s.cacheDir, "thumb-"+src.fingerprint+".jpg")
	// A persisted thumbnail already matches the current source fingerprint.
	// Probe only on misses, before taking a slot from the encoding workers.
	if regularNonempty(path) {
		touch(path)
		return path, nil
	}
	src, err = s.inspectResolved(ctx, src)
	if err != nil {
		return "", err
	}
	err = s.ensureFile(ctx, path, src, 90*time.Second, func(ctx context.Context, temp string) error {
		at := math.Min(30, math.Max(0, src.details.Duration*0.1))
		return s.engine.Thumbnail(ctx, src.full, temp, at)
	})
	return path, err
}

func (s *Service) Subtitles(ctx context.Context, raw string, index int) (string, error) {
	src, err := s.inspect(ctx, raw)
	if err != nil {
		return "", err
	}
	found := false
	for _, stream := range src.details.SubtitleTracks {
		if stream.Index == index {
			if stream.Kind != "text" {
				return "", fmt.Errorf("%w: image subtitles require a burned rendition", ErrInvalid)
			}
			found = true
		}
	}
	if !found {
		return "", fmt.Errorf("%w: subtitle stream %d does not exist", ErrInvalid, index)
	}
	path := filepath.Join(s.cacheDir, "subtitle-"+src.fingerprint+"-"+strconv.Itoa(index)+".vtt")
	err = s.ensureFile(ctx, path, src, 5*time.Minute, func(ctx context.Context, temp string) error { return s.engine.Subtitles(ctx, src.full, temp, index) })
	return path, err
}

func (s *Service) ensureFile(ctx context.Context, path string, src source, timeout time.Duration, generate func(context.Context, string) error) error {
	if regularNonempty(path) {
		touch(path)
		return nil
	}
	s.mu.Lock()
	call, exists := s.files[path]
	if !exists {
		if len(s.files) >= maxPending {
			s.mu.Unlock()
			return ErrBusy
		}
		call = &fileCall{done: make(chan struct{})}
		s.files[path] = call
		go func() {
			ctx, cancel := context.WithTimeout(s.ctx, timeout)
			defer cancel()
			if err := acquire(ctx, s.slots); err != nil {
				call.err = err
			} else {
				defer func() { <-s.slots }()
				limit := int64(4 << 20)
				if strings.HasSuffix(path, ".vtt") {
					limit = 64 << 20
				}
				temp, _, err := s.createStage(limit, limit, false)
				if err == nil {
					defer s.discardStage(temp)
					err = s.guardDisk(ctx, temp, func(ctx context.Context) error { return generate(ctx, temp) })
					if err == nil {
						err = s.unchanged(src)
					}
					if err == nil {
						err = s.publish(temp, path)
					}
				}
				call.err = err
			}
			s.mu.Lock()
			delete(s.files, path)
			close(call.done)
			s.mu.Unlock()
		}()
	}
	s.mu.Unlock()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-s.ctx.Done():
		return s.ctx.Err()
	case <-call.done:
		return call.err
	}
}

func (s *Service) unchanged(src source) error {
	current, err := s.resolve(src.rel)
	if err != nil {
		return err
	}
	if current.fingerprint != src.fingerprint {
		return ErrSourceChanged
	}
	return nil
}

func regularNonempty(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular() && info.Size() > 0
}

func touch(path string) { now := time.Now(); _ = os.Chtimes(path, now, now) }
