package jobs

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"log"
	"strings"
	"sync"
	"time"
)

const (
	maxConcurrentDownloads = 2
	maxRememberedJobs      = 24
	maxSourceURLLength     = 4096
)

var (
	ErrInvalidURL  = errors.New("enter a valid YouTube URL")
	ErrUnavailable = errors.New("YouTube download service is unavailable")
	ErrBusy        = errors.New("two YouTube downloads are already running; wait for one to finish")
	ErrNotFound    = errors.New("YouTube download not found")
)

// Status describes the current phase of a YouTube download.
type Status string

const (
	StatusQueued      Status = "queued"
	StatusDownloading Status = "downloading"
	StatusProcessing  Status = "processing"
	StatusComplete    Status = "complete"
	StatusFailed      Status = "failed"
)

// Job is the client-visible state of one YouTube download.
type Job struct {
	ID       string `json:"id"`
	Status   Status `json:"status"`
	Progress int    `json:"progress"`
	FilePath string `json:"filePath,omitempty"`
	Error    string `json:"error,omitempty"`

	request Request
}

// Progress is emitted while media is fetched and prepared.
type Progress struct {
	Status  Status
	Percent int
}

// Downloader fetches one video and publishes the finished file into outputDir.
type Downloader interface {
	Ready(context.Context) error
	Inspect(context.Context, string) (Options, error)
	Download(context.Context, Request, string, func(Progress)) (string, error)
}

// Service validates requests and owns in-memory download job state.
type Service struct {
	downloader func(int) (Downloader, error)
	outputDir  string
	logger     *log.Logger

	mu      sync.RWMutex
	jobs    map[string]Job
	order   []string
	running int
}

// NewService creates a YouTube download service.
func NewService(downloader func(int) (Downloader, error), outputDir string, logger *log.Logger) *Service {
	if logger == nil {
		logger = log.Default()
	}
	return &Service{
		downloader: downloader,
		outputDir:  outputDir,
		logger:     logger,
		jobs:       make(map[string]Job),
	}
}

// Ready verifies that yt-dlp and its mandatory proxy are reachable.
func (s *Service) Ready(ctx context.Context) error {
	_, err := s.readyDownloader(ctx, 0)
	return err
}

func (s *Service) readyDownloader(ctx context.Context, port int) (Downloader, error) {
	if s.downloader == nil {
		return nil, ErrUnavailable
	}
	d, err := s.downloader(port)
	if err != nil {
		return nil, err
	}
	if d == nil {
		return nil, ErrUnavailable
	}
	if err := d.Ready(ctx); err != nil {
		return nil, errors.Join(ErrUnavailable, err)
	}
	return d, nil
}

// Start validates a YouTube URL and starts one background download.
func (s *Service) Start(input Request) (Job, error) {
	if input.Quality < 0 || input.Quality > 1080 || len(input.Audio) > 128 || len(input.Subtitle) > 48 {
		return Job{}, ErrSelection
	}
	sourceURL, err := normalizeYouTubeURL(input.URL)
	input.URL = sourceURL
	if err != nil {
		return Job{}, err
	}
	// Pin the proxy before the readiness check and keep it through completion.
	downloader, err := s.readyDownloader(context.Background(), input.Port)
	if err != nil {
		return Job{}, err
	}

	s.mu.Lock()
	for _, existing := range s.jobs {
		if existing.request == input && (existing.Status == StatusQueued || existing.Status == StatusDownloading || existing.Status == StatusProcessing) {
			s.mu.Unlock()
			return publicJob(existing), nil
		}
	}
	if s.running >= maxConcurrentDownloads {
		s.mu.Unlock()
		return Job{}, ErrBusy
	}
	id, err := newJobID()
	if err != nil {
		s.mu.Unlock()
		return Job{}, err
	}
	s.pruneLocked()
	job := Job{ID: id, Status: StatusQueued, request: input}
	s.jobs[id] = job
	s.order = append(s.order, id)
	s.running++
	s.mu.Unlock()

	go s.run(id, input, downloader)
	return publicJob(job), nil
}

// Get returns the latest state of a download job.
func (s *Service) Get(id string) (Job, error) {
	s.mu.RLock()
	job, ok := s.jobs[strings.TrimSpace(id)]
	s.mu.RUnlock()
	if !ok {
		return Job{}, ErrNotFound
	}
	return publicJob(job), nil
}

func (s *Service) run(id string, request Request, downloader Downloader) {
	s.update(id, Progress{Status: StatusDownloading})
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Hour)
	defer cancel()
	filePath, err := downloader.Download(ctx, request, s.outputDir, func(progress Progress) {
		s.update(id, progress)
	})

	s.mu.Lock()
	job := s.jobs[id]
	if err != nil {
		job.Status = StatusFailed
		job.Error = PublicMessage(err)
		s.logger.Printf("YouTube download %s failed: %v", id, err)
	} else {
		job.Status = StatusComplete
		job.Progress = 100
		job.FilePath = filePath
	}
	s.jobs[id] = job
	s.running--
	s.mu.Unlock()
}

func (s *Service) update(id string, progress Progress) {
	s.mu.Lock()
	defer s.mu.Unlock()
	job, ok := s.jobs[id]
	if !ok {
		return
	}
	if progress.Status == StatusDownloading || progress.Status == StatusProcessing {
		job.Status = progress.Status
	}
	progress.Percent = max(0, min(100, progress.Percent))
	if progress.Percent > job.Progress || progress.Status == StatusProcessing {
		job.Progress = progress.Percent
	}
	s.jobs[id] = job
}

func (s *Service) pruneLocked() {
	for len(s.order) >= maxRememberedJobs {
		removeAt := -1
		for index, id := range s.order {
			status := s.jobs[id].Status
			if status == StatusComplete || status == StatusFailed {
				removeAt = index
				break
			}
		}
		if removeAt < 0 {
			return
		}
		delete(s.jobs, s.order[removeAt])
		s.order = append(s.order[:removeAt], s.order[removeAt+1:]...)
	}
}

func publicJob(job Job) Job {
	job.request = Request{}
	return job
}

func (s *Service) Inspect(ctx context.Context, raw string, port int) (Options, error) {
	source, err := normalizeYouTubeURL(raw)
	if err != nil {
		return Options{}, err
	}
	d, err := s.readyDownloader(ctx, port)
	if err != nil {
		return Options{}, err
	}
	return d.Inspect(ctx, source)
}

func newJobID() (string, error) {
	buffer := make([]byte, 12)
	if _, err := rand.Read(buffer); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buffer), nil
}
