package youtubeclient

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"

	youtubeapp "evd/internal/application/youtube"
)

func (c *Client) GetProxy(ctx context.Context) (youtubeapp.ProxySettings, error) {
	return c.proxy(ctx, http.MethodGet, "/proxy", 0)
}

func (c *Client) CheckProxy(ctx context.Context, port int) (youtubeapp.ProxySettings, error) {
	return c.proxy(ctx, http.MethodPost, "/proxy/check", port)
}

func (c *Client) SetProxy(ctx context.Context, port int) (youtubeapp.ProxySettings, error) {
	return c.proxy(ctx, http.MethodPost, "/proxy", port)
}

func (c *Client) proxy(ctx context.Context, method, path string, port int) (youtubeapp.ProxySettings, error) {
	var empty youtubeapp.ProxySettings
	var body io.Reader
	if method == http.MethodPost {
		if !youtubeapp.ValidPort(port) {
			return empty, youtubeapp.ErrInvalidPort
		}
		payload, err := json.Marshal(map[string]int{"port": port})
		if err != nil {
			return empty, youtubeapp.ErrUnavailable
		}
		body = bytes.NewReader(payload)
	}
	request, err := c.newRequest(method, path, body)
	if err != nil {
		return empty, err
	}
	if body != nil {
		request.Header.Set("Content-Type", "application/json")
	}
	response, err := c.http.Do(request.WithContext(ctx))
	if err != nil {
		return empty, youtubeapp.ErrUnavailable
	}
	defer response.Body.Close()
	switch response.StatusCode {
	case http.StatusOK:
	case http.StatusBadRequest:
		return empty, youtubeapp.ErrInvalidPort
	case http.StatusInternalServerError:
		return empty, youtubeapp.ErrProxySave
	default:
		return empty, youtubeapp.ErrUnavailable
	}

	// Decode only the public fields. A malformed response must never confirm
	// an unverified port or a different selection.
	data, err := io.ReadAll(io.LimitReader(response.Body, maxResponseBody+1))
	var settings youtubeapp.ProxySettings
	if err != nil || len(data) > maxResponseBody || json.Unmarshal(data, &settings) != nil ||
		(method == http.MethodPost && settings.Port != port) {
		return empty, youtubeapp.ErrUnavailable
	}
	found := false
	for _, allowed := range settings.Ports {
		if !youtubeapp.ValidPort(allowed) {
			return empty, youtubeapp.ErrUnavailable
		}
		if allowed == settings.Port {
			found = true
		}
	}
	if !found {
		return empty, youtubeapp.ErrUnavailable
	}
	return settings, nil
}
