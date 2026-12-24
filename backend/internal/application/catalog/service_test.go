package catalog

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type testStore struct{ root string }

func (s testStore) ResolveVideoPath(raw string) (string, string, error) {
	if raw != "movie.mkv" {
		return "", "", os.ErrNotExist
	}
	path := filepath.Join(s.root, raw)
	_, err := os.Stat(path)
	return raw, path, err
}
func (s testStore) MP4Paths(string) (string, string, string) {
	return s.root, filepath.Join(s.root, "core.mp4"), "/core.mp4"
}

type testEngine struct {
	probe       Probe
	probeByPath map[string]Probe
	probes      atomic.Int32
	calls       atomic.Int32
	thumbs      atomic.Int32
	subtitles   atomic.Int32
	started     chan struct{}
	release     chan struct{}
	fail        error
	mu          sync.Mutex
	plan        RenditionPlan
}

func (e *testEngine) Probe(_ context.Context, path string) (Probe, error) {
	e.probes.Add(1)
	if probe, exists := e.probeByPath[path]; exists {
		return probe, nil
	}
	return e.probe, nil
}
func (e *testEngine) Thumbnail(_ context.Context, _, output string, _ float64) error {
	e.thumbs.Add(1)
	return os.WriteFile(output, []byte("jpeg-fixture"), 0o600)
}
func (e *testEngine) Subtitles(_ context.Context, _, output string, _ int) error {
	e.subtitles.Add(1)
	return os.WriteFile(output, []byte("WEBVTT\n\n00:00:02.000 --> 00:00:03.000\nHello\n"), 0o600)
}
func (e *testEngine) Rendition(ctx context.Context, plan RenditionPlan, output string, progress func(Progress)) error {
	e.calls.Add(1)
	e.mu.Lock()
	e.plan = plan
	e.mu.Unlock()
	speed := 2.0
	progress(Progress{ProcessedSeconds: 5, Speed: &speed})
	if e.started != nil {
		select {
		case e.started <- struct{}{}:
		default:
		}
	}
	if e.release != nil {
		select {
		case <-e.release:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	if e.fail != nil {
		return e.fail
	}
	return os.WriteFile(output, []byte("seekable-mp4-fixture"), 0o600)
}

func fixtureProbe() Probe {
	var p Probe
	p.Format.Duration, p.Format.StartTime = "10", "0"
	p.Streams = []Stream{
		{Index: 0, CodecType: "video", CodecName: "h264", PixelFormat: "yuv420p", Width: 320, Height: 180, StartTime: "0", Duration: "10"},
		{Index: 1, CodecType: "audio", CodecName: "aac", Channels: 2},
		{Index: 2, CodecType: "audio", CodecName: "ac3", Channels: 6},
		{Index: 3, CodecType: "subtitle", CodecName: "subrip"},
		{Index: 4, CodecType: "subtitle", CodecName: "hdmv_pgs_subtitle"},
	}
	return p
}

func fixtureService(t testing.TB) (*Service, *testEngine, string) {
	t.Helper()
	root := t.TempDir()
	path := filepath.Join(root, "movie.mkv")
	if err := os.WriteFile(path, []byte("original source"), 0o600); err != nil {
		t.Fatal(err)
	}
	engine := &testEngine{probe: fixtureProbe()}
	service, err := NewService(testStore{root}, engine, t.TempDir(), nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(service.Close)
	service.availableBytes = func(string) (int64, error) { return 1 << 50, nil }
	return service, engine, path
}

func intp(n int) *int { return &n }

func awaitJob(t *testing.T, service *Service, id string) PreparationJob {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		job, err := service.Preparation(context.Background(), id)
		if err != nil {
			t.Fatal(err)
		}
		if job.Status == "ready" || job.Status == "failed" {
			return job
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("job did not settle")
	return PreparationJob{}
}

func TestSelectionValidatesAbsoluteSourceIndices(t *testing.T) {
	s, _, _ := fixtureService(t)
	for _, selection := range []Selection{
		{Path: "movie.mkv", AudioIndex: intp(0)},
		{Path: "movie.mkv", AudioIndex: intp(-1)},
		{Path: "movie.mkv", SubtitleIndex: intp(3)},
		{Path: "movie.mkv", SubtitleIndex: intp(99)},
	} {
		if _, err := s.Prepare(context.Background(), selection); !errors.Is(err, ErrInvalid) {
			t.Errorf("selection %+v: %v", selection, err)
		}
	}
	if _, err := s.Subtitles(context.Background(), "movie.mkv", 4); !errors.Is(err, ErrInvalid) {
		t.Fatalf("bitmap exported as text: %v", err)
	}
	job, err := s.Prepare(context.Background(), Selection{Path: "movie.mkv", AudioIndex: intp(2), SubtitleIndex: intp(4)})
	if err != nil {
		t.Fatal(err)
	}
	if completed := awaitJob(t, s, job.ID); completed.Status != "ready" {
		t.Fatal(completed.Error)
	}
}

func TestPreparationDeduplicatesNormalizedSelection(t *testing.T) {
	s, engine, _ := fixtureService(t)
	engine.started, engine.release = make(chan struct{}, 1), make(chan struct{})
	first, err := s.Prepare(context.Background(), Selection{Path: "movie.mkv"})
	if err != nil {
		t.Fatal(err)
	}
	<-engine.started
	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			job, err := s.Prepare(context.Background(), Selection{Path: "movie.mkv", AudioIndex: intp(1)})
			if err != nil || job.ID != first.ID {
				t.Errorf("deduplication: %+v, %v", job, err)
			}
		}()
	}
	wg.Wait()
	measured, err := s.Preparation(context.Background(), first.ID)
	if err != nil || measured.Phase != "transcoding" || measured.Progress != 50 || measured.Speed == nil || *measured.Speed != 2 || measured.ETASeconds == nil || *measured.ETASeconds != 2.5 {
		t.Fatalf("measured progress was not exposed: %+v %v", measured, err)
	}
	close(engine.release)
	job := awaitJob(t, s, first.ID)
	if job.Status != "ready" || engine.calls.Load() != 1 {
		t.Fatalf("job=%+v, ffmpeg calls=%d", job, engine.calls.Load())
	}
	if job.Progress != 100 || job.URL == "" {
		t.Fatalf("ready job: %+v", job)
	}
	path, err := s.Rendition(context.Background(), first.ID)
	if err != nil || !regularNonempty(path) {
		t.Fatalf("rendition: %s %v", path, err)
	}
	// A new process must recover a finalized artifact, not redo its conversion.
	reopened, err := NewService(s.store, s.engine, filepath.Dir(s.cacheDir), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	if recovered, err := reopened.Preparation(context.Background(), first.ID); err != nil || recovered.Status != "ready" {
		t.Fatalf("recovery: %+v %v", recovered, err)
	}
}

func TestPreparationReportsErrorsAndRetry(t *testing.T) {
	s, engine, _ := fixtureService(t)
	engine.fail = errors.New("decoder rejected corrupt packet")
	job, err := s.Prepare(context.Background(), Selection{Path: "movie.mkv"})
	if err != nil {
		t.Fatal(err)
	}
	failed := awaitJob(t, s, job.ID)
	if failed.Status != "failed" || failed.Phase != "failed" || !strings.Contains(failed.Error, "corrupt packet") || failed.URL != "" {
		t.Fatalf("failure hidden: %+v", failed)
	}
	if _, err := s.Rendition(context.Background(), job.ID); !errors.Is(err, ErrNotReady) {
		t.Fatalf("failed output exposed: %v", err)
	}
	engine.fail = nil
	retried, err := s.Prepare(context.Background(), Selection{Path: "movie.mkv"})
	if err != nil {
		t.Fatal(err)
	}
	if awaitJob(t, s, retried.ID).Status != "ready" {
		t.Fatal("retry failed")
	}
}

func TestSourceChangesInvalidateMetadataFramesAndRenditions(t *testing.T) {
	s, engine, sourcePath := fixtureService(t)
	ctx := context.Background()
	oldThumb, err := s.Thumbnail(ctx, "movie.mkv")
	if err != nil {
		t.Fatal(err)
	}
	job, err := s.Prepare(ctx, Selection{Path: "movie.mkv"})
	if err != nil {
		t.Fatal(err)
	}
	if awaitJob(t, s, job.ID).Status != "ready" {
		t.Fatal("initial preparation failed")
	}
	if err := os.WriteFile(sourcePath, []byte("replacement source with a different fingerprint"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Rendition(ctx, job.ID); !errors.Is(err, ErrSourceChanged) {
		t.Fatalf("stale rendition: %v", err)
	}
	newThumb, err := s.Thumbnail(ctx, "movie.mkv")
	if err != nil || newThumb == oldThumb || engine.thumbs.Load() != 2 {
		t.Fatalf("thumbnail invalidation: %s %s %v", oldThumb, newThumb, err)
	}
	newJob, err := s.Prepare(ctx, Selection{Path: "movie.mkv"})
	if err != nil || newJob.ID == job.ID {
		t.Fatalf("job invalidation: %+v %v", newJob, err)
	}
	if awaitJob(t, s, newJob.ID).Status != "ready" {
		t.Fatal("replacement preparation failed")
	}
}

func TestChangedSourceIsNeverPublished(t *testing.T) {
	s, engine, sourcePath := fixtureService(t)
	engine.started, engine.release = make(chan struct{}, 1), make(chan struct{})
	job, err := s.Prepare(context.Background(), Selection{Path: "movie.mkv"})
	if err != nil {
		t.Fatal(err)
	}
	<-engine.started
	if err := os.WriteFile(sourcePath, []byte("changed during conversion"), 0o600); err != nil {
		t.Fatal(err)
	}
	close(engine.release)
	failed := awaitJob(t, s, job.ID)
	if failed.Status != "failed" || !strings.Contains(failed.Error, ErrSourceChanged.Error()) {
		t.Fatalf("changed source was published: %+v", failed)
	}
}

func TestThumbnailSurvivesRestartWithoutProbe(t *testing.T) {
	s, engine, path := fixtureService(t)
	ctx := context.Background()
	first, err := s.Thumbnail(ctx, "movie.mkv")
	if err != nil {
		t.Fatal(err)
	}
	s.Close()
	reopened, err := NewService(s.store, engine, filepath.Dir(s.cacheDir), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	reopened.availableBytes = s.availableBytes
	if got, err := reopened.Thumbnail(ctx, "movie.mkv"); err != nil || got != first {
		t.Fatalf("cached thumbnail: %q, %v", got, err)
	}
	if engine.probes.Load() != 1 || engine.thumbs.Load() != 1 {
		t.Fatal("reading a cached thumbnail repeated media work")
	}
	if err := os.WriteFile(path, []byte("new source"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got, err := reopened.Thumbnail(ctx, "movie.mkv"); err != nil || got == first {
		t.Fatalf("replacement thumbnail: %q, %v", got, err)
	}
	if engine.probes.Load() != 2 || engine.thumbs.Load() != 2 {
		t.Fatal("a replacement source must be probed and processed again")
	}
}

type countingStore struct {
	PathStore
	resolves int
}

func (s *countingStore) ResolveVideoPath(raw string) (string, string, error) {
	s.resolves++
	return s.PathStore.ResolveVideoPath(raw)
}

func TestRecoveredRenditionChecksSourceOncePerRequest(t *testing.T) {
	s, engine, path := fixtureService(t)
	ctx := context.Background()
	job, err := s.Prepare(ctx, Selection{Path: "movie.mkv"})
	if err != nil {
		t.Fatal(err)
	}
	if awaitJob(t, s, job.ID).Status != "ready" {
		t.Fatal("preparation failed")
	}
	s.Close()
	store := &countingStore{PathStore: s.store}
	reopened, err := NewService(store, engine, filepath.Dir(s.cacheDir), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	if _, err := reopened.Rendition(ctx, job.ID); err != nil || store.resolves != 1 {
		t.Fatalf("recovered playback: %d source checks, %v", store.resolves, err)
	}
	if err := os.WriteFile(path, []byte("new source"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := reopened.Rendition(ctx, job.ID); !errors.Is(err, ErrSourceChanged) {
		t.Fatalf("stale playback: %v", err)
	}
}

func TestTextSubtitlesAreCachedWithoutRendition(t *testing.T) {
	s, engine, _ := fixtureService(t)
	for i := 0; i < 2; i++ {
		path, err := s.Subtitles(context.Background(), "movie.mkv", 3)
		if err != nil || !regularNonempty(path) {
			t.Fatalf("subtitles: %s %v", path, err)
		}
	}
	if engine.subtitles.Load() != 1 || engine.calls.Load() != 0 {
		t.Fatal("text subtitles caused duplicate extraction or video conversion")
	}
}

func TestVideoAlignmentRejectsChangedOffset(t *testing.T) {
	source, output := fixtureProbe(), fixtureProbe()
	source.Format.StartTime, source.Streams[0].StartTime = "5", "5.4"
	output.Streams[0].StartTime = "0.4"
	if !alignedVideo(source, output) {
		t.Fatal("normalized source origin should align")
	}
	output.Streams[0].StartTime = "0"
	if alignedVideo(source, output) {
		t.Fatal("prepared video with a different relative offset must not be reused")
	}
}

func TestQueuedJobDoesNotInventProgress(t *testing.T) {
	s, engine, _ := fixtureService(t)
	engine.started, engine.release = make(chan struct{}, 1), make(chan struct{})
	first, err := s.Prepare(context.Background(), Selection{Path: "movie.mkv", AudioIndex: intp(1)})
	if err != nil {
		t.Fatal(err)
	}
	<-engine.started
	second, err := s.Prepare(context.Background(), Selection{Path: "movie.mkv", AudioIndex: intp(2)})
	if err != nil {
		t.Fatal(err)
	}
	if second.Status != "queued" || second.Phase != "queued" || second.Progress != 0 || second.Speed != nil || second.ETASeconds != nil {
		t.Fatalf("queued job invented progress: %+v", second)
	}
	// A long encode must not occupy the lightweight thumbnail/extraction slot.
	if _, err := s.Thumbnail(context.Background(), "movie.mkv"); err != nil {
		t.Fatal(err)
	}
	close(engine.release)
	if awaitJob(t, s, first.ID).Status != "ready" || awaitJob(t, s, second.ID).Status != "ready" {
		t.Fatal("queued work did not complete")
	}
}

func TestPreparedVideoReusePreservesSourceAudioAndTimeline(t *testing.T) {
	s, engine, _ := fixtureService(t)
	engine.probe.Streams[0].CodecName = "vp9"
	engine.probe.Format.StartTime, engine.probe.Streams[0].StartTime = "5", "5.4"
	dir, prepared, _ := s.store.MP4Paths("movie.mkv")
	originalBytes := []byte("incumbent prepared artifact must remain untouched")
	if err := os.WriteFile(prepared, originalBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, ".mp4transcoded"), []byte("core-version"), 0o600); err != nil {
		t.Fatal(err)
	}
	preparedProbe := fixtureProbe()
	preparedProbe.Streams[0].StartTime = "0.4"
	engine.probeByPath = map[string]Probe{prepared: preparedProbe}
	src, err := s.inspect(context.Background(), "movie.mkv")
	if err != nil {
		t.Fatal(err)
	}
	plan := s.makePlan(context.Background(), src, Selection{AudioIndex: intp(2)})
	if !plan.CopyVideo || plan.VideoSource != prepared || plan.Source != src.full || plan.AudioIndex == nil || *plan.AudioIndex != 2 || plan.AudioCodec != "ac3" {
		t.Fatalf("incorrect read-only prepared reuse: %+v", plan)
	}
	after, err := os.ReadFile(prepared)
	if err != nil || string(after) != string(originalBytes) {
		t.Fatal("core artifact was changed")
	}
	preparedProbe.Streams[0].StartTime = "0"
	engine.probeByPath[prepared] = preparedProbe
	plan = s.makePlan(context.Background(), src, Selection{AudioIndex: intp(2)})
	if plan.CopyVideo || plan.VideoSource != "" {
		t.Fatal("misaligned prepared timeline was reused")
	}
}

func TestCacheEvictsOldCompletedArtifacts(t *testing.T) {
	s, _, _ := fixtureService(t)
	for i := 0; i <= maxRecords; i++ {
		path := filepath.Join(s.cacheDir, "thumb-"+strconv.Itoa(i)+".jpg")
		if err := os.WriteFile(path, []byte("frame"), 0o600); err != nil {
			t.Fatal(err)
		}
		stamp := time.Unix(int64(i+1), 0)
		if err := os.Chtimes(path, stamp, stamp); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.pruneCache(""); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(s.cacheDir)
	if err != nil || len(entries) != maxRecords {
		t.Fatalf("bounded cache: %d %v", len(entries), err)
	}
	if _, err := os.Stat(filepath.Join(s.cacheDir, "thumb-0.jpg")); !os.IsNotExist(err) {
		t.Fatalf("oldest artifact retained: %v", err)
	}
}

func TestIncumbentConversionWaitIsReadOnlyAndCancellable(t *testing.T) {
	s, engine, _ := fixtureService(t)
	engine.probe.Streams[0].CodecName = "vp9"
	_, prepared, _ := s.store.MP4Paths("movie.mkv")
	staging := prepared + ".tmp.mp4"
	if err := os.WriteFile(staging, []byte("active core conversion"), 0o600); err != nil {
		t.Fatal(err)
	}
	src, err := s.inspect(context.Background(), "movie.mkv")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if err := s.waitForIncumbentVideo(ctx, src, Selection{}); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("incumbent wait: %v", err)
	}
	data, err := os.ReadFile(staging)
	if err != nil || string(data) != "active core conversion" || engine.calls.Load() != 0 {
		t.Fatal("incumbent conversion was modified or duplicated")
	}
}

func TestFingerprintChangesWhenModificationTimeIsRestored(t *testing.T) {
	s, _, path := fixtureService(t)
	first, err := s.resolve("movie.mkv")
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("replaced source"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, info.ModTime(), info.ModTime()); err != nil {
		t.Fatal(err)
	}
	second, err := s.resolve("movie.mkv")
	if err != nil || first.fingerprint == second.fingerprint {
		t.Fatalf("restored modification time concealed a source change: %v", err)
	}
}

func TestServiceRequiresInjectedEngine(t *testing.T) {
	if _, err := NewService(testStore{t.TempDir()}, nil, t.TempDir(), nil); err == nil {
		t.Fatal("missing engine must fail rather than create an implicit concrete adapter")
	}
}
