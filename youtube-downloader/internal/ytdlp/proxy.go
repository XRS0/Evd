package ytdlp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"evd-youtube-downloader/internal/jobs"
)

var (
	ErrProxyPort        = errors.New("proxy port is not allowed")
	ErrProxyUnavailable = errors.New("YouTube is unavailable through this proxy")
	ErrProxyState       = errors.New("could not save proxy selection")
)

type ProxySettings struct {
	Port  int   `json:"port"`
	Ports []int `json:"ports"`
}

// Only the port is selectable. The host, protocol and PO-token origin are
// deployment settings and never come from the API or persisted state.
type ProxySelector struct {
	base      *Downloader
	host      string
	ports     []int
	stateFile string
	check     func(context.Context, *http.Client) error

	mu   sync.RWMutex
	port int
}

func NewProxySelector(base *Downloader, allowed, stateFile string) (*ProxySelector, error) {
	host, rawPort, err := net.SplitHostPort(base.proxyAddress)
	if err != nil {
		return nil, err
	}
	initial, err := strconv.Atoi(rawPort)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(allowed) == "" {
		allowed = rawPort
	}
	s := &ProxySelector{base: base, host: host, port: initial, stateFile: strings.TrimSpace(stateFile), check: checkYouTube}
	for _, value := range strings.Split(allowed, ",") {
		port, err := strconv.ParseUint(strings.TrimSpace(value), 10, 16)
		if err != nil || port == 0 {
			return nil, fmt.Errorf("invalid port in YOUTUBE_PROXY_PORTS: %q", value)
		}
		if !slices.Contains(s.ports, int(port)) {
			s.ports = append(s.ports, int(port))
		}
	}
	if !slices.Contains(s.ports, initial) {
		return nil, errors.New("YOUTUBE_PROXY_PORTS must include the port in YOUTUBE_PROXY_URL")
	}
	if s.stateFile != "" {
		data, err := os.ReadFile(s.stateFile)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return nil, fmt.Errorf("reading YouTube proxy selection: %w", err)
		}
		if err == nil {
			var saved proxyState
			if err := json.Unmarshal(data, &saved); err != nil {
				return nil, fmt.Errorf("invalid YouTube proxy selection: %w", err)
			}
			// A changed allowlist overrides an old selection.
			if slices.Contains(s.ports, saved.Port) {
				s.port = saved.Port
			}
		}
	}
	return s, nil
}

func (s *ProxySelector) Current() jobs.Downloader {
	d, _ := s.ForPort(0)
	return d
}

// An optional per-import override never mutates the persisted selection.
func (s *ProxySelector) ForPort(port int) (jobs.Downloader, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	d := *s.base
	if port == 0 {
		port = s.port
	}
	if !slices.Contains(s.ports, port) {
		return nil, ErrProxyPort
	}
	d.proxyAddress = net.JoinHostPort(s.host, strconv.Itoa(port))
	return &d, nil
}

func (s *ProxySelector) Settings() ProxySettings {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return ProxySettings{Port: s.port, Ports: slices.Clone(s.ports)}
}

func (s *ProxySelector) Check(ctx context.Context, port int, save bool) (ProxySettings, error) {
	if !slices.Contains(s.ports, port) {
		return ProxySettings{}, ErrProxyPort
	}
	ctx, cancel := context.WithTimeout(ctx, 7*time.Second)
	defer cancel()
	client := proxyClient(net.JoinHostPort(s.host, strconv.Itoa(port)))
	defer client.CloseIdleConnections()
	if err := s.check(ctx, client); err != nil || ctx.Err() != nil {
		return ProxySettings{}, ErrProxyUnavailable
	}
	if save {
		// Network I/O is outside this lock. Serialize disk and memory updates
		// so concurrent successful requests cannot leave them out of sync.
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.stateFile != "" {
			if err := saveProxyState(s.stateFile, port); err != nil {
				return ProxySettings{}, ErrProxyState
			}
		}
		s.port = port
	}
	return ProxySettings{Port: port, Ports: slices.Clone(s.ports)}, nil
}

func proxyClient(address string) *http.Client {
	// Go 1.21's SOCKS5 transport sends the destination hostname to the proxy
	// (socks5h semantics). Never consult HTTP_PROXY, NO_PROXY or local DNS for YouTube.
	transport := &http.Transport{
		Proxy:             http.ProxyURL(&url.URL{Scheme: "socks5", Host: address}),
		DisableKeepAlives: true,
	}
	return &http.Client{
		Transport:     transport,
		Timeout:       7 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

func checkYouTube(ctx context.Context, client *http.Client) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://www.youtube.com/generate_204", nil)
	if err != nil {
		return err
	}
	res, err := client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusNoContent {
		return ErrProxyUnavailable
	}
	return nil
}

type proxyState struct {
	Port int `json:"port"`
}

func saveProxyState(path string, port int) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	file, err := os.CreateTemp(dir, ".proxy-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	err = json.NewEncoder(file).Encode(proxyState{Port: port})
	if err == nil {
		err = file.Sync()
	}
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(file.Name(), path)
}
