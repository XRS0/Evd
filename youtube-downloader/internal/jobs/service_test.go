package jobs

import (
	"context"
	"io"
	"log"
	"sync"
	"testing"
	"time"
)

type blockingDownloader struct {
	started chan struct{}
	release chan struct{}

	mu    sync.Mutex
	calls int
}

func (d *blockingDownloader) Inspect(context.Context, string) (Options, error) { return Options{}, nil }
func (d *blockingDownloader) Ready(context.Context) error                      { return nil }

func (d *blockingDownloader) Download(_ context.Context, _ Request, _ string, update func(Progress)) (string, error) {
	d.mu.Lock()
	d.calls++
	if d.calls == 1 {
		close(d.started)
	}
	d.mu.Unlock()
	update(Progress{Status: StatusDownloading, Percent: 40})
	<-d.release
	return "video.mp4", nil
}

func TestStartReusesRunningJobForSameVideo(t *testing.T) {
	t.Parallel()
	downloader := &blockingDownloader{started: make(chan struct{}), release: make(chan struct{})}
	service := NewService(func(int) (Downloader, error) { return downloader, nil }, t.TempDir(), log.New(io.Discard, "", 0))

	first, err := service.Start(Request{URL: "https://youtu.be/abc12345678?si=first"})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-downloader.started:
	case <-time.After(time.Second):
		t.Fatal("download did not start")
	}
	second, err := service.Start(Request{URL: "https://www.youtube.com/watch?v=abc12345678&list=x"})
	if err != nil {
		t.Fatal(err)
	}
	if second.ID != first.ID {
		t.Fatalf("duplicate start returned job %q, want %q", second.ID, first.ID)
	}

	downloader.mu.Lock()
	calls := downloader.calls
	downloader.mu.Unlock()
	if calls != 1 {
		t.Fatalf("downloader called %d times, want 1", calls)
	}
	close(downloader.release)
}

func TestStartUsesOneProxySnapshotPerJob(t *testing.T) {
	first := &blockingDownloader{started: make(chan struct{}), release: make(chan struct{})}
	second := &blockingDownloader{started: make(chan struct{}), release: make(chan struct{})}
	defer close(first.release)
	defer close(second.release)
	next := first
	service := NewService(func(int) (Downloader, error) {
		selected := next
		next = second
		return selected, nil
	}, t.TempDir(), nil)
	for _, test := range []struct {
		url        string
		downloader *blockingDownloader
	}{
		{"https://youtu.be/first123456", first},
		{"https://youtu.be/second12345", second},
	} {
		if _, err := service.Start(Request{URL: test.url}); err != nil {
			t.Fatal(err)
		}
		select {
		case <-test.downloader.started:
		case <-time.After(time.Second):
			t.Fatalf("wrong downloader for %s", test.url)
		}
	}
}

func TestDifferentChoicesDoNotShareJobs(t *testing.T) {
	d := &blockingDownloader{started: make(chan struct{}), release: make(chan struct{})}
	defer close(d.release)
	s := NewService(func(int) (Downloader, error) { return d, nil }, t.TempDir(), nil)
	r := Request{URL: "https://youtube.com/shorts/abc12345678?si=x", Quality: 720}
	first, err := s.Start(r)
	if err != nil {
		t.Fatal(err)
	}
	r.Audio = "ru"
	second, err := s.Start(r)
	if err != nil || first.ID == second.ID {
		t.Fatalf("job %q: %v", second.ID, err)
	}
	r.Subtitle = "en"
	if _, err := s.Start(r); err != ErrBusy {
		t.Errorf("unexpected capacity %v", err)
	}
	for _, url := range []string{"https://youtube.com/watch?list=y", "https://www.youtube.com@other.test/watch?v=abc12345678", "https://youtu.be/abc12345678/extra", "https://www.youtube.com/watch?v=short"} {
		if _, err := normalizeYouTubeURL(url); err != ErrInvalidURL {
			t.Errorf("accepted %s", url)
		}
	}
	if PublicMessage(io.ErrUnexpectedEOF) == io.ErrUnexpectedEOF.Error() {
		t.Fatal("leaked internal error")
	}
}
