package media

import (
	"context"
	"io"
	"log"
	"os"
	"path/filepath"
	"testing"
	"time"

	mediadomain "evd/internal/domain/media"
)

type mediaTestRepository struct {
	videos []mediadomain.Video
}

func (r *mediaTestRepository) ListVideos() ([]mediadomain.Video, error) {
	return append([]mediadomain.Video(nil), r.videos...), nil
}

func (r *mediaTestRepository) ResolveVideoPath(string) (string, string, error) {
	return "", "", nil
}

func (r *mediaTestRepository) DeleteVideo(string) error { return nil }

func (r *mediaTestRepository) HLSPaths(string) (string, string, string) {
	return "", "", ""
}

func (r *mediaTestRepository) MP4Paths(string) (string, string, string) {
	return "", "", ""
}

type mediaTestDownloads struct {
	incomplete     map[string]struct{}
	prewarmBlocked map[string]struct{}
}

func (d *mediaTestDownloads) IncompleteVideoPaths() (map[string]struct{}, error) {
	return d.incomplete, nil
}

func (d *mediaTestDownloads) PrewarmBlockedVideoPaths() (map[string]struct{}, error) {
	return d.prewarmBlocked, nil
}

func TestListVideosHidesIncompleteTorrentPayloads(t *testing.T) {
	repository := &mediaTestRepository{videos: []mediadomain.Video{
		{Name: "episode.mkv", Path: "season/episode.mkv", Size: 700, ModifiedAt: time.Unix(10, 0)},
		{Name: "upload.mp4", Path: "upload.mp4", Size: 500, ModifiedAt: time.Unix(20, 0)},
	}}
	downloads := &mediaTestDownloads{incomplete: map[string]struct{}{"season/episode.mkv": {}}}
	service := NewService(repository, nil, downloads, log.New(io.Discard, "", 0))

	videos, err := service.ListVideos()
	if err != nil {
		t.Fatalf("ListVideos() error = %v", err)
	}
	if len(videos) != 1 || videos[0].Path != "upload.mp4" {
		t.Fatalf("ListVideos() = %#v, want only completed upload", videos)
	}
}

func TestMP4PrewarmSkipsUnselectedTorrentPayloads(t *testing.T) {
	repository := &mediaTestRepository{videos: []mediadomain.Video{
		{Name: "episode.mkv", Path: "season/episode.mkv", Size: 700, ModifiedAt: time.Unix(10, 0)},
	}}
	downloads := &mediaTestDownloads{prewarmBlocked: map[string]struct{}{"season/episode.mkv": {}}}
	service := NewService(repository, nil, downloads, log.New(io.Discard, "", 0))

	service.enqueuePrewarmCandidates()
	if len(service.prewarmQueue) != 0 {
		t.Fatalf("prewarm queue length = %d, want 0", len(service.prewarmQueue))
	}
}

type mp4TestRepository struct {
	root string
}

func (r *mp4TestRepository) ListVideos() ([]mediadomain.Video, error) { return nil, nil }
func (r *mp4TestRepository) ResolveVideoPath(raw string) (string, string, error) {
	return raw, filepath.Join(r.root, raw), nil
}
func (r *mp4TestRepository) DeleteVideo(string) error { return nil }
func (r *mp4TestRepository) HLSPaths(string) (string, string, string) {
	return "", "", ""
}
func (r *mp4TestRepository) MP4Paths(rel string) (string, string, string) {
	outputDir := filepath.Join(r.root, "prepared")
	return outputDir, filepath.Join(outputDir, rel), "/api/stream-mp4/" + rel
}

type mp4TestConverter struct {
	compatible bool
	converted  chan string
	release    chan struct{}
}

func (c *mp4TestConverter) HLSMarkerVersion() string { return "test" }
func (c *mp4TestConverter) MP4MarkerVersion() string { return "test" }
func (c *mp4TestConverter) MP4Compatible(context.Context, string) (bool, error) {
	return c.compatible, nil
}
func (c *mp4TestConverter) ConvertHLS(context.Context, string, string, string) error {
	return nil
}
func (c *mp4TestConverter) ConvertHLSFollow(context.Context, string, string, string, time.Duration) error {
	return nil
}
func (c *mp4TestConverter) ConvertMP4WithProgress(_ context.Context, inputPath, outputPath string, onProgress func(int)) error {
	c.converted <- inputPath
	<-c.release
	if err := os.WriteFile(outputPath, make([]byte, mp4ReadyMinBytes), 0o644); err != nil {
		return err
	}
	onProgress(100)
	return nil
}
func (c *mp4TestConverter) StreamMP4(context.Context, string, io.Writer, bool, time.Duration) error {
	return nil
}

func TestStartMP4UsesCompatibleMP4Directly(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "compatible.mp4"), []byte("source"), 0o644); err != nil {
		t.Fatal(err)
	}
	converter := &mp4TestConverter{
		compatible: true,
		converted:  make(chan string, 1),
		release:    make(chan struct{}),
	}
	service := NewService(&mp4TestRepository{root: root}, converter, nil, log.New(io.Discard, "", 0))

	status, err := service.StartMP4(context.Background(), "compatible.mp4")
	if err != nil {
		t.Fatalf("StartMP4() error = %v", err)
	}
	if !status.Ready || !status.Direct || status.State != mediadomain.StateReady {
		t.Fatalf("StartMP4() status = %#v, want ready direct source", status)
	}
	select {
	case path := <-converter.converted:
		t.Fatalf("compatible source was converted: %s", path)
	default:
	}
}

func TestStartMP4ConvertsIncompatibleMP4(t *testing.T) {
	root := t.TempDir()
	sourcePath := filepath.Join(root, "av1.mp4")
	if err := os.WriteFile(sourcePath, []byte("source"), 0o644); err != nil {
		t.Fatal(err)
	}
	converter := &mp4TestConverter{
		converted: make(chan string, 1),
		release:   make(chan struct{}),
	}
	service := NewService(&mp4TestRepository{root: root}, converter, nil, log.New(io.Discard, "", 0))

	status, err := service.StartMP4(context.Background(), "av1.mp4")
	if err != nil {
		t.Fatalf("StartMP4() error = %v", err)
	}
	if status.State != mediadomain.StateProcessing || status.Direct {
		t.Fatalf("StartMP4() status = %#v, want processing conversion", status)
	}
	select {
	case convertedPath := <-converter.converted:
		if convertedPath != sourcePath {
			t.Fatalf("converted path = %q, want %q", convertedPath, sourcePath)
		}
	case <-time.After(time.Second):
		close(converter.release)
		t.Fatal("incompatible MP4 conversion did not start")
	}
	close(converter.release)

	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		status, err = service.MP4Status(context.Background(), "av1.mp4")
		if err != nil {
			t.Fatalf("MP4Status() error = %v", err)
		}
		if status.Ready {
			if status.Direct || status.URL == "" {
				t.Fatalf("MP4Status() status = %#v, want prepared output", status)
			}
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("MP4Status() never became ready: %#v", status)
}
