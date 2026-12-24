package ytdlp

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"evd-youtube-downloader/internal/jobs"
)

const (
	progressPrefix = "EVD_PROGRESS="
	filePrefix     = "EVD_FILE="
	maxOutputLines = 12
)

// Downloader runs yt-dlp with mandatory SOCKS5 and PO-token services.
type Downloader struct {
	cache          *previewCache
	binary         string
	proxyAddress   string
	potProviderURL string
	providerClient *http.Client
}

// NewDownloader creates a yt-dlp adapter with mandatory isolated-network dependencies.
func NewDownloader(binary, proxyURL, potProviderURL string) (*Downloader, error) {
	binary = strings.TrimSpace(binary)
	if binary == "" {
		binary = "yt-dlp"
	}
	proxyURL = strings.TrimSpace(proxyURL)
	proxy, err := url.Parse(proxyURL)
	if err != nil || proxy.Scheme != "socks5h" || proxy.Hostname() == "" || proxy.User != nil || proxy.Path != "" || proxy.RawQuery != "" || proxy.ForceQuery || proxy.Fragment != "" {
		return nil, errors.New("YOUTUBE_PROXY_URL must be an unauthenticated socks5h origin")
	}
	if port, err := strconv.ParseUint(proxy.Port(), 10, 16); err != nil || port == 0 {
		return nil, errors.New("YOUTUBE_PROXY_URL must include a valid port")
	}
	potProviderURL = strings.TrimRight(strings.TrimSpace(potProviderURL), "/")
	provider, err := url.Parse(potProviderURL)
	if err != nil || provider.Scheme != "http" || provider.Host == "" || provider.User != nil || provider.Path != "" || provider.RawQuery != "" || provider.Fragment != "" {
		return nil, errors.New("YOUTUBE_POT_PROVIDER_URL must be an unauthenticated HTTP origin")
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	return &Downloader{
		binary: binary, cache: &previewCache{loading: make(map[string]chan struct{})},
		proxyAddress:   proxy.Host,
		potProviderURL: potProviderURL,
		providerClient: &http.Client{Transport: transport, Timeout: 4 * time.Second},
	}, nil
}

// Ready verifies yt-dlp, the mandatory proxy listener and the PO-token provider.
func (d *Downloader) Ready(ctx context.Context) error {
	if _, err := exec.LookPath(d.binary); err != nil {
		return fmt.Errorf("locating yt-dlp: %w", err)
	}
	dialer := net.Dialer{Timeout: 3 * time.Second}
	connection, err := dialer.DialContext(ctx, "tcp", d.proxyAddress)
	if err != nil {
		return fmt.Errorf("connecting to YouTube proxy: %w", err)
	}
	if err := connection.Close(); err != nil {
		return fmt.Errorf("closing YouTube proxy check: %w", err)
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, d.potProviderURL+"/ping", nil)
	if err != nil {
		return fmt.Errorf("creating PO-token provider check: %w", err)
	}
	response, err := d.providerClient.Do(request)
	if err != nil {
		return fmt.Errorf("connecting to PO-token provider: %w", err)
	}
	defer response.Body.Close()
	if response.StatusCode < http.StatusOK || response.StatusCode >= http.StatusMultipleChoices {
		return fmt.Errorf("PO-token provider returned %s", response.Status)
	}
	return nil
}

// Download fetches one non-live video and returns its path relative to outputDir.
func (d *Downloader) Download(ctx context.Context, input jobs.Request, outputDir string, update func(jobs.Progress)) (string, error) {
	for attempt := 0; attempt < 2; attempt++ {
		meta, err := d.preview(ctx, input.URL)
		if err != nil {
			return "", err
		}
		selector, label, err := meta.selection(input)
		if err != nil {
			d.forget(input.URL)
			return "", err
		}
		path, err := d.download(ctx, input, outputDir, update, meta.raw, selector, label)
		if err == nil {
			return path, nil
		}
		if err == errExpired || err == errFormats {
			d.forget(input.URL)
		}
		if err != errExpired || attempt != 0 || ctx.Err() != nil {
			return "", err
		}
	}
	return "", errExpired
}

func (d *Downloader) download(ctx context.Context, input jobs.Request, outputDir string, update func(jobs.Progress), raw []byte, selector, label string) (string, error) {
	root, err := filepath.Abs(outputDir)
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(root, 0o755); err != nil {
		return "", err
	}
	tempDir, err := os.MkdirTemp("", "evd-youtube-*")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(tempDir)

	info := filepath.Join(tempDir, "source.info.json")
	if err := os.WriteFile(info, raw, 0600); err != nil {
		return "", errSave
	}
	args := d.commonArgs()
	if input.Subtitle != "" {
		args = append(args, "--embed-subs", "--sub-langs", input.Subtitle, "--sub-format", "vtt")
	}
	args = append(args,
		"--load-info-json", info, "--abort-on-unavailable-fragments",
		"--newline",
		"--no-simulate",
		"--no-overwrites",
		"--windows-filenames",
		"--paths", "home:"+tempDir,
		"--paths", "temp:"+tempDir,
		"--output", "%(title).110B"+label+" [%(id)s].%(ext)s",
		"--format", selector,
		"--merge-output-format", "mp4",
		"--progress-template", "download:"+progressPrefix+"%(info.format_id)s=%(progress._percent_str)s",
		"--print", "after_move:"+filePrefix+"%(filepath)s",
	)
	command := exec.CommandContext(ctx, d.binary, args...)
	command.WaitDelay = 2 * time.Second
	stdout, err := command.StdoutPipe()
	if err != nil {
		return "", err
	}
	stderr, err := command.StderrPipe()
	if err != nil {
		return "", err
	}
	if err := command.Start(); err != nil {
		return "", err
	}

	lines := make(chan string)
	scanErrors := make(chan error, 2)
	var scanners sync.WaitGroup
	scanners.Add(2)
	scan := func(scanner *bufio.Scanner) {
		defer scanners.Done()
		scanner.Buffer(make([]byte, 32*1024), 1024*1024)
		for scanner.Scan() {
			lines <- scanner.Text()
		}
		scanErrors <- scanner.Err()
	}
	go scan(bufio.NewScanner(stdout))
	go scan(bufio.NewScanner(stderr))
	go func() {
		scanners.Wait()
		close(lines)
		close(scanErrors)
	}()

	var finalPath string
	recentOutput := make([]string, 0, maxOutputLines)
	for line := range lines {
		if percent, ok := parseProgress(line, selector); ok {
			status := jobs.StatusDownloading
			if percent >= 100 {
				status = jobs.StatusProcessing
			}
			update(jobs.Progress{Status: status, Percent: min(99, percent)})
			continue
		}
		if path, ok := prefixedValue(line, filePrefix); ok {
			finalPath = path
			continue
		}
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		if len(line) > 500 {
			line = line[:500]
		}
		if len(recentOutput) == maxOutputLines {
			copy(recentOutput, recentOutput[1:])
			recentOutput = recentOutput[:maxOutputLines-1]
		}
		recentOutput = append(recentOutput, line)
	}

	var scanErr error
	for err := range scanErrors {
		if err != nil {
			scanErr = errors.Join(scanErr, err)
		}
	}
	waitErr := command.Wait()
	if waitErr != nil {
		detail := strings.Join(recentOutput, "\n")
		if detail == "" {
			detail = waitErr.Error()
		}
		return "", failure(detail)
	}
	if scanErr != nil {
		return "", fmt.Errorf("reading yt-dlp output: %w", scanErr)
	}
	if finalPath == "" {
		return "", errors.New("yt-dlp completed without publishing a video file")
	}

	relative, err := validateFinishedFile(tempDir, finalPath)
	if err != nil {
		return "", err
	}
	if filepath.Base(relative) != relative {
		return "", errSave
	}
	if err := verifyMP4(ctx, finalPath, input); err != nil {
		return "", err
	}
	if err := publish(ctx, finalPath, filepath.Join(root, relative), input); err != nil {
		return "", err
	}
	return relative, nil
}

func parseProgress(line, selector string) (int, bool) {
	value, ok := prefixedValue(line, progressPrefix)
	if !ok {
		return 0, false
	}
	id, value, ok := strings.Cut(value, "=")
	if !ok {
		return 0, false
	}
	value = strings.TrimSpace(strings.TrimSuffix(value, "%"))
	percent, err := strconv.ParseFloat(value, 64)
	if err != nil {
		return 0, false
	}
	// Two separate streams each report 0..100. Reserve the final
	// percentage for merging, verification and publication.
	if _, audio, split := strings.Cut(selector, "+"); split {
		if id == audio {
			percent = 90 + percent/10
		} else {
			percent *= 0.9
		}
	}
	return max(0, min(100, int(math.Round(percent)))), true
}

func prefixedValue(line, prefix string) (string, bool) {
	value, ok := strings.CutPrefix(line, prefix)
	return strings.TrimSpace(value), ok
}

func validateFinishedFile(root, rawPath string) (string, error) {
	fullPath, err := filepath.Abs(strings.TrimSpace(rawPath))
	if err != nil {
		return "", err
	}
	relative, err := filepath.Rel(root, fullPath)
	if err != nil || relative == "." || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
		return "", errors.New("yt-dlp returned a file outside the video library")
	}
	if strings.ToLower(filepath.Ext(relative)) != ".mp4" {
		return "", errors.New("yt-dlp did not produce an MP4 video")
	}
	info, err := os.Lstat(fullPath)
	if err != nil {
		return "", fmt.Errorf("locating downloaded video: %w", err)
	}
	if !info.Mode().IsRegular() || info.Size() == 0 {
		return "", errors.New("yt-dlp produced an empty video file")
	}
	return filepath.ToSlash(relative), nil
}
