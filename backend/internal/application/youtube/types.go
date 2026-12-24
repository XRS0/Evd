// Package youtube defines the internal contract shared by the HTTP transport
// and the isolated YouTube download service client.
package youtube

import "errors"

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
}

// ProxySettings deliberately exposes only port numbers. Host, protocol,
// credentials and the list of permitted ports are owned by the downloader.
type ProxySettings struct {
	Port  int   `json:"port"`
	Ports []int `json:"ports"`
}

var (
	ErrInvalidPort = errors.New("invalid YouTube proxy port")
	ErrProxySave   = errors.New("failed to save YouTube proxy port")
)

func ValidPort(port int) bool { return port >= 1 && port <= 65535 }
