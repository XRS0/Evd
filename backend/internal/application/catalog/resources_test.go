package catalog

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"sync/atomic"
	"testing"
	"time"
)

func TestCacheResourceConfiguration(t *testing.T) {
	for name, value := range map[string]int64{
		"PRODUCT_MEDIA_CACHE_BYTES":        14 << 30,
		"PRODUCT_MEDIA_MAX_ARTIFACT_BYTES": 8 << 30,
		"PRODUCT_MEDIA_MIN_FREE_BYTES":     2 << 30,
		"PRODUCT_MEDIA_RECENT_SECONDS":     1800,
	} {
		t.Setenv(name, strconv.FormatInt(value, 10))
	}
	limits, err := readCacheLimits()
	if err != nil || limits.cacheBytes != 14<<30 || limits.artifactBytes != 8<<30 || limits.minFreeBytes != 2<<30 || limits.recentFor != 30*time.Minute {
		t.Fatalf("limits: %+v %v", limits, err)
	}
	t.Setenv("PRODUCT_MEDIA_MAX_ARTIFACT_BYTES", "15")
	t.Setenv("PRODUCT_MEDIA_CACHE_BYTES", "14")
	if _, err := readCacheLimits(); err == nil {
		t.Fatal("artifact larger than cache was accepted")
	}
	t.Setenv("PRODUCT_MEDIA_MAX_ARTIFACT_BYTES", "not-bytes")
	if _, err := readCacheLimits(); err == nil {
		t.Fatal("invalid byte limit was accepted")
	}
}

func TestProductionSizedSourceFitsDefaultArtifactLimit(t *testing.T) {
	s, engine, path := fixtureService(t)
	s.limits = cacheLimits{cacheBytes: defaultCacheBytes, artifactBytes: defaultArtifactBytes, minFreeBytes: 2 << 30, recentFor: 30 * time.Minute}
	s.availableBytes = func(string) (int64, error) { return 17 << 30, nil }
	// Sparse input verifies admission without allocating or copying movie data.
	file, err := os.OpenFile(path, os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if err := file.Truncate(6_990_000_000); err != nil {
		file.Close()
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	job, err := s.Prepare(context.Background(), Selection{Path: "movie.mkv"})
	if err != nil {
		t.Fatal(err)
	}
	if completed := awaitJob(t, s, job.ID); completed.Status != "ready" {
		t.Fatalf("normal production movie rejected: %+v", completed)
	}
	engine.mu.Lock()
	limit := engine.plan.MaxBytes
	engine.mu.Unlock()
	if limit < 6_990_000_000 || limit > 8<<30 {
		t.Fatalf("unsafe or insufficient source limit: %d", limit)
	}
}

func TestActiveAndRecentlyServedRenditionsAreNeverEvicted(t *testing.T) {
	s, _, _ := fixtureService(t)
	job, err := s.Prepare(context.Background(), Selection{Path: "movie.mkv"})
	if err != nil {
		t.Fatal(err)
	}
	if awaitJob(t, s, job.ID).Status != "ready" {
		t.Fatal("preparation failed")
	}
	file, release, err := s.OpenRendition(context.Background(), job.ID)
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	path := s.renditionPath(job.ID)
	old := time.Unix(1, 0)
	if err := os.Chtimes(path, old, old); err != nil {
		t.Fatal(err)
	}
	s.limits.cacheBytes = 1
	if err := s.pruneCache(""); !errors.Is(err, ErrCapacity) {
		t.Fatalf("active cache pressure: %v", err)
	}
	if !regularNonempty(path) {
		t.Fatal("active rendition was deleted")
	}
	data, err := io.ReadAll(file)
	if err != nil || len(data) == 0 {
		t.Fatalf("active stream interrupted: %v", err)
	}
	release()
	if err := s.pruneCache(""); !errors.Is(err, ErrCapacity) {
		t.Fatalf("recently served cache pressure: %v", err)
	}
	if !regularNonempty(path) {
		t.Fatal("recently served rendition was deleted")
	}
	if err := os.Chtimes(path, old, old); err != nil {
		t.Fatal(err)
	}
	if err := s.pruneCache(""); err != nil {
		t.Fatal(err)
	}
	if regularNonempty(path) || regularNonempty(filepath.Join(s.cacheDir, "rendition-"+job.ID+".json")) {
		t.Fatal("eligible old rendition and manifest were not evicted together")
	}
}

func TestDiskAdmissionPreservesFreeReserve(t *testing.T) {
	s, _, _ := fixtureService(t)
	s.availableBytes = func(string) (int64, error) { return s.limits.minFreeBytes + diskSafetyHeadroom + (16 << 20), nil }
	if _, _, err := s.createStage(32<<20, 64<<20, false); !errors.Is(err, ErrCapacity) {
		t.Fatalf("insufficient disk admitted: %v", err)
	}
	if len(s.stages) != 0 {
		t.Fatal("failed admission retained a disk reservation")
	}
}

func TestConcurrentStagesReserveFutureGrowth(t *testing.T) {
	s, _, _ := fixtureService(t)
	s.limits.cacheBytes = 1 << 30
	s.availableBytes = func(string) (int64, error) { return s.limits.minFreeBytes + diskSafetyHeadroom + (256 << 20), nil }
	first, firstLimit, err := s.createStage(64<<20, 128<<20, false)
	if err != nil {
		t.Fatal(err)
	}
	defer s.discardStage(first)
	second, secondLimit, err := s.createStage(64<<20, 128<<20, false)
	if err != nil {
		t.Fatal(err)
	}
	defer s.discardStage(second)
	if firstLimit+secondLimit > 256<<20 {
		t.Fatal("staging reservations exceed available disk")
	}
	if _, _, err := s.createStage(4<<20, 4<<20, false); !errors.Is(err, ErrCapacity) {
		t.Fatalf("future disk growth was not reserved: %v", err)
	}
	s.discardStage(first)
	third, _, err := s.createStage(4<<20, 4<<20, false)
	if err != nil {
		t.Fatal(err)
	}
	s.discardStage(third)
}

func TestLowDiskDuringProcessingCancelsOnlyOwnWork(t *testing.T) {
	s, _, _ := fixtureService(t)
	var free atomic.Int64
	free.Store(17 << 30)
	s.availableBytes = func(string) (int64, error) { return free.Load(), nil }
	stage, _, err := s.createStage(32<<20, 64<<20, false)
	if err != nil {
		t.Fatal(err)
	}
	defer s.discardStage(stage)
	core := filepath.Join(t.TempDir(), "core.tmp.mp4")
	if err := os.WriteFile(core, []byte("untouched core conversion"), 0o600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	err = s.guardDisk(ctx, stage, func(ctx context.Context) error {
		free.Store(s.limits.minFreeBytes)
		<-ctx.Done()
		return ctx.Err()
	})
	if !errors.Is(err, ErrCapacity) {
		t.Fatalf("disk guard did not report capacity failure: %v", err)
	}
	data, err := os.ReadFile(core)
	if err != nil || string(data) != "untouched core conversion" {
		t.Fatal("disk guard touched core artifacts")
	}
	s.discardStage(stage)
	if _, err := os.Stat(stage); !os.IsNotExist(err) {
		t.Fatalf("cancelled staging file survived: %v", err)
	}
}

func TestCapacityFailureDoesNotDeleteRecentRenditions(t *testing.T) {
	s, _, _ := fixtureService(t)
	path := filepath.Join(s.cacheDir, "rendition-recent.mp4")
	if err := os.WriteFile(path, []byte("recently served movie"), 0o600); err != nil {
		t.Fatal(err)
	}
	s.limits.cacheBytes = 128
	if _, _, err := s.createStage(128, 128, false); !errors.Is(err, ErrCapacity) {
		t.Fatalf("new work should fail instead of evicting a recent movie: %v", err)
	}
	if !regularNonempty(path) {
		t.Fatal("new work deleted a recently served movie")
	}
}

func TestStagingHardLimitCancelsProcessing(t *testing.T) {
	s, _, _ := fixtureService(t)
	stage, limit, err := s.createStage(16, 32, false)
	if err != nil {
		t.Fatal(err)
	}
	defer s.discardStage(stage)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	err = s.guardDisk(ctx, stage, func(ctx context.Context) error {
		if err := os.WriteFile(stage, make([]byte, int(limit+1)), 0o600); err != nil {
			return err
		}
		<-ctx.Done()
		return ctx.Err()
	})
	if !errors.Is(err, ErrCapacity) {
		t.Fatalf("staging overflow was not cancelled: %v", err)
	}
}

func TestAdmissionEvictsOnlyEligibleProductArtifacts(t *testing.T) {
	s, _, _ := fixtureService(t)
	old := filepath.Join(s.cacheDir, "thumb-old.jpg")
	if err := os.WriteFile(old, []byte("old frame"), 0o600); err != nil {
		t.Fatal(err)
	}
	core := filepath.Join(t.TempDir(), "core.mp4")
	if err := os.WriteFile(core, []byte("active incumbent movie"), 0o600); err != nil {
		t.Fatal(err)
	}
	s.availableBytes = func(string) (int64, error) {
		free := s.limits.minFreeBytes + diskSafetyHeadroom
		if regularNonempty(old) {
			return free + (32 << 20), nil
		}
		return free + (128 << 20), nil
	}
	stage, _, err := s.createStage(64<<20, 64<<20, false)
	if err != nil {
		t.Fatal(err)
	}
	defer s.discardStage(stage)
	if regularNonempty(old) {
		t.Fatal("eligible old cache artifact was not reclaimed")
	}
	data, err := os.ReadFile(core)
	if err != nil || string(data) != "active incumbent movie" {
		t.Fatal("admission affected incumbent artifacts")
	}
}

func TestStageLimitAccountsForEvictedManifestAndUnknownStage(t *testing.T) {
	s, _, _ := fixtureService(t)
	s.limits.cacheBytes = 1000
	for name, size := range map[string]int{
		"rendition-old.mp4":   150,
		"rendition-old.json":  25,
		".catalog-other.part": 100,
	} {
		path := filepath.Join(s.cacheDir, name)
		if err := os.WriteFile(path, make([]byte, size), 0o600); err != nil {
			t.Fatal(err)
		}
		old := time.Unix(1, 0)
		if err := os.Chtimes(path, old, old); err != nil {
			t.Fatal(err)
		}
	}
	stage, limit, err := s.createStage(850, 1000, false)
	if err != nil {
		t.Fatal(err)
	}
	defer s.discardStage(stage)
	if limit != 900 || !regularNonempty(filepath.Join(s.cacheDir, ".catalog-other.part")) {
		t.Fatalf("stage limit: %d, want 900 with unknown stage preserved", limit)
	}
}

func BenchmarkStageAdmission(b *testing.B) {
	s, _, _ := fixtureService(b)
	for i := 0; i < maxRecords-1; i++ {
		path := filepath.Join(s.cacheDir, "thumb-"+strconv.Itoa(i)+".jpg")
		if err := os.WriteFile(path, []byte("frame"), 0o600); err != nil {
			b.Fatal(err)
		}
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		stage, _, err := s.createStage(4<<20, 4<<20, false)
		if err != nil {
			b.Fatal(err)
		}
		s.discardStage(stage)
	}
}
