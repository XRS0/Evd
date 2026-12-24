package httpapi

import (
	"context"
	"net/http/httptest"
	"strings"
	"testing"

	"evd-youtube-downloader/internal/ytdlp"
)

type fakeProxy struct {
	port int
}

func (p *fakeProxy) Settings() ytdlp.ProxySettings {
	return ytdlp.ProxySettings{Port: p.port, Ports: []int{1081, 1080, 40000}}
}

func (p *fakeProxy) Check(_ context.Context, port int, save bool) (ytdlp.ProxySettings, error) {
	switch port {
	case 1080:
		return ytdlp.ProxySettings{}, ytdlp.ErrProxyUnavailable
	case 40000:
		return ytdlp.ProxySettings{}, ytdlp.ErrProxyState
	case 1081:
		if save {
			p.port = port
		}
		result := p.Settings()
		result.Port = port
		return result, nil
	default:
		return ytdlp.ProxySettings{}, ytdlp.ErrProxyPort
	}
}

func TestProxyAPI(t *testing.T) {
	api := New(nil, &fakeProxy{port: 40000})
	const initial = `{"port":40000,"ports":[1081,1080,40000]}`
	const selected = `{"port":1081,"ports":[1081,1080,40000]}`
	for _, tc := range []struct {
		method, path, body string
		status             int
		want               string
	}{
		{"GET", "/proxy", "", 200, initial},
		{"POST", "/proxy/check", `{"port":1081}`, 200, selected},
		{"GET", "/proxy", "", 200, initial},
		{"POST", "/proxy/check", `{"port":1080}`, 503, ""},
		{"POST", "/proxy", `{"port":1080}`, 503, ""},
		{"POST", "/proxy", `{"port":40000}`, 500, ""},
		{"POST", "/proxy", `{"port":9999}`, 400, ""},
		{"POST", "/proxy/check", `{"port":9999}`, 400, ""},
		{"POST", "/proxy", `{"port":1081,"host":"other"}`, 400, ""},
		{"POST", "/proxy", `{"port":"1081"}`, 400, ""},
		{"POST", "/proxy", `{"port":1081}{}`, 400, ""},
		{"POST", "/proxy", `{}`, 400, ""},
		{"POST", "/proxy", `{"port":1081}`, 200, selected},
		{"GET", "/proxy", "", 200, selected},
	} {
		w := httptest.NewRecorder()
		api.ServeHTTP(w, httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body)))
		if w.Code != tc.status || (tc.want != "" && strings.TrimSpace(w.Body.String()) != tc.want) {
			t.Errorf("%s %s %s: %d %q", tc.method, tc.path, tc.body, w.Code, w.Body)
		}
	}
}
