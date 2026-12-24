package youtubeclient

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"time"

	youtubeapp "evd/internal/application/youtube"
)

// The product extension handles previews and starts. Existing core clients
// can still start a default import and poll all jobs with the old contract.
type Import struct {
	URL      string `json:"url"`
	Port     int    `json:"port,omitempty"`
	Quality  int    `json:"quality,omitempty"`
	Audio    string `json:"audio,omitempty"`
	Subtitle string `json:"subtitle,omitempty"`
}

type Options struct {
	Title     string `json:"title"`
	Duration  int    `json:"duration"`
	Port      int    `json:"port"`
	Qualities []struct {
		Height   int   `json:"height"`
		FPS      int   `json:"fps"`
		Bytes    int64 `json:"bytes"`
		Combined bool  `json:"combined"`
	} `json:"qualities"`
	Audio []struct {
		ID       string `json:"id"`
		Language string `json:"language"`
		Label    string `json:"label"`
		Bitrate  int    `json:"bitrate"`
		Bytes    int64  `json:"bytes"`
	} `json:"audio"`
	Subtitles []string `json:"subtitles"`
}

// No cookies, client headers, upstream URLs or unrecognized JSON fields
// cross the boundary between the browser and the isolated downloader.
func (c *Client) Import(ctx context.Context, input Import, preview bool) (int, any) {
	path := "/jobs"
	var result any = &youtubeapp.Job{}
	client := *c.http
	if preview {
		path = "/options"
		result = &Options{}
		client.Timeout = 48 * time.Second
	}
	body, _ := json.Marshal(input)
	req, err := c.newRequest(http.MethodPost, path, bytes.NewReader(body))
	if err != nil {
		return 503, nil
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := client.Do(req.WithContext(ctx))
	if err != nil {
		return 503, nil
	}
	defer res.Body.Close()
	switch res.StatusCode {
	case 400, 422, 429:
		message, err := io.ReadAll(io.LimitReader(res.Body, 512))
		if err != nil || len(message) == 512 {
			return 503, nil
		}
		return res.StatusCode, map[string]string{"error": string(bytes.TrimSpace(message))}
	case 200, 202:
		if (res.StatusCode == 200) != preview {
			return 503, nil
		}
		data, err := io.ReadAll(io.LimitReader(res.Body, maxResponseBody+1))
		if err != nil || len(data) > maxResponseBody || json.Unmarshal(data, result) != nil {
			return 503, nil
		}
		switch item := result.(type) {
		case *Options:
			if item.Title == "" || !youtubeapp.ValidPort(item.Port) || (input.Port != 0 && item.Port != input.Port) || len(item.Qualities) == 0 {
				return 503, nil
			}
		case *youtubeapp.Job:
			if item.ID == "" || !validStatus(item.Status) {
				return 503, nil
			}
		}
		return res.StatusCode, result
	default:
		return 503, nil
	}
}
