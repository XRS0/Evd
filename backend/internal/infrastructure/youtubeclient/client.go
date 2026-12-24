package youtubeclient

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	youtubeapp "evd/internal/application/youtube"
)

const maxResponseBody = 1 << 20

// Client calls the isolated YouTube downloader over the private Docker network.
type Client struct {
	baseURL string
	http    *http.Client
}

// NewClient creates a private HTTP client for the downloader service.
func NewClient(rawBaseURL string) *Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	return &Client{
		baseURL: strings.TrimRight(strings.TrimSpace(rawBaseURL), "/"),
		http: &http.Client{
			Timeout:       10 * time.Second,
			Transport:     transport,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
	}
}

// Start creates or reuses a background YouTube download job.
func (c *Client) Start(rawURL string) (youtubeapp.Job, error) {
	payload, err := json.Marshal(map[string]string{"url": rawURL})
	if err != nil {
		return youtubeapp.Job{}, err
	}
	request, err := c.newRequest(http.MethodPost, "/jobs", bytes.NewReader(payload))
	if err != nil {
		return youtubeapp.Job{}, err
	}
	request.Header.Set("Content-Type", "application/json")
	return c.do(request, http.StatusAccepted)
}

// Get returns the latest state of a download job.
func (c *Client) Get(id string) (youtubeapp.Job, error) {
	request, err := c.newRequest(http.MethodGet, "/jobs/"+url.PathEscape(strings.TrimSpace(id)), nil)
	if err != nil {
		return youtubeapp.Job{}, err
	}
	return c.do(request, http.StatusOK)
}

func (c *Client) newRequest(method, path string, body io.Reader) (*http.Request, error) {
	if c.baseURL == "" {
		return nil, youtubeapp.ErrUnavailable
	}
	request, err := http.NewRequest(method, c.baseURL+path, body)
	if err != nil {
		return nil, youtubeapp.ErrUnavailable
	}
	return request, nil
}

func (c *Client) do(request *http.Request, expectedStatus int) (youtubeapp.Job, error) {
	response, err := c.http.Do(request)
	if err != nil {
		return youtubeapp.Job{}, youtubeapp.ErrUnavailable
	}
	defer response.Body.Close()

	body := io.LimitReader(response.Body, maxResponseBody)
	if response.StatusCode != expectedStatus {
		message, _ := io.ReadAll(body)
		return youtubeapp.Job{}, responseError(response.StatusCode, strings.TrimSpace(string(message)))
	}
	var job youtubeapp.Job
	decoder := json.NewDecoder(body)
	if err := decoder.Decode(&job); err != nil {
		return youtubeapp.Job{}, youtubeapp.ErrUnavailable
	}
	if job.ID == "" || !validStatus(job.Status) {
		return youtubeapp.Job{}, youtubeapp.ErrUnavailable
	}
	return job, nil
}

func responseError(status int, message string) error {
	if message == "" {
		message = http.StatusText(status)
	}
	if status >= http.StatusInternalServerError {
		return youtubeapp.ErrUnavailable
	}
	switch status {
	case http.StatusBadRequest:
		return youtubeapp.ErrInvalidURL
	case http.StatusNotFound:
		return youtubeapp.ErrNotFound
	case http.StatusTooManyRequests:
		return youtubeapp.ErrBusy
	default:
		return errors.New(message)
	}
}

func validStatus(status youtubeapp.Status) bool {
	switch status {
	case youtubeapp.StatusQueued, youtubeapp.StatusDownloading, youtubeapp.StatusProcessing, youtubeapp.StatusComplete, youtubeapp.StatusFailed:
		return true
	default:
		return false
	}
}
