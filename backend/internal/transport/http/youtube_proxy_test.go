package http

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	authapp "evd/internal/application/auth"
	"evd/internal/infrastructure/youtubeclient"
)

const proxyRoute = "/api/settings/youtube-proxy"

type proxyTestAuth struct{ authUseCases }

func (proxyTestAuth) Authenticate(token string) (authapp.User, error) {
	if token != "active" {
		return authapp.User{}, authapp.ErrUnauthorized
	}
	return authapp.User{ID: "viewer"}, nil
}

func proxyTestRouter(t *testing.T, downloader http.HandlerFunc) http.Handler {
	t.Helper()
	server := httptest.NewServer(downloader)
	t.Cleanup(server.Close)
	return NewRouter(&Handler{youtube: youtubeclient.NewClient(server.URL), auth: proxyTestAuth{}}, t.TempDir())
}

func TestProxyRoutesRequireSessionAndForwardOnlyPort(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct{ method, suffix, requestBody string }{
		{"GET", "", ""},
		{"POST", "/check", `{"port":40001}`},
		{"POST", "", `{"port":40001}`},
	} {
		t.Run(tc.method+tc.suffix, func(t *testing.T) {
			router := proxyTestRouter(t, func(w http.ResponseWriter, r *http.Request) {
				if r.Method != tc.method || r.RequestURI != "/proxy"+tc.suffix {
					t.Errorf("unexpected request %s %s", r.Method, r.RequestURI)
				}
				if r.Header.Get("Cookie") != "" || r.Header.Get("Authorization") != "" {
					t.Error("forwarded user credentials to downloader")
				}
				body, err := io.ReadAll(r.Body)
				if err != nil || string(body) != tc.requestBody {
					t.Errorf("downstream body %q, err %v", body, err)
				}
				if tc.method == "POST" && r.Header.Get("Content-Type") != "application/json" {
					t.Error("downstream request is not JSON")
				}
				_, _ = io.WriteString(w, `{"port":40001,"ports":[40000,40001],"host":"internal-only"}`)
			})
			for _, token := range []string{"", "expired", "active"} {
				req := httptest.NewRequest(tc.method, "https://deck.local:8443"+proxyRoute+tc.suffix+"?host=private", strings.NewReader(tc.requestBody))
				req.Header.Set("Content-Type", "application/json; charset=utf-8")
				req.Header.Set("Origin", "https://deck.local:8443")
				req.Header.Set("Sec-Fetch-Site", "same-origin")
				if token != "" {
					req.AddCookie(&http.Cookie{Name: sessionCookieName, Value: token})
				}
				w := httptest.NewRecorder()
				router.ServeHTTP(w, req)
				if token != "active" {
					if w.Code != http.StatusUnauthorized {
						t.Errorf("unauthenticated status %d", w.Code)
					}
					continue
				}
				if w.Code != http.StatusOK || strings.TrimSpace(w.Body.String()) != `{"port":40001,"ports":[40000,40001]}` ||
					w.Header().Get("Content-Type") != "application/json" || w.Header().Get("Cache-Control") != "no-store" {
					t.Errorf("response %d, headers %v, body %s", w.Code, w.Header(), w.Body)
				}
			}
		})
	}
}

func TestProxyRejectsInvalidRequestsBeforeForwarding(t *testing.T) {
	t.Parallel()
	router := proxyTestRouter(t, func(w http.ResponseWriter, _ *http.Request) {
		t.Error("invalid request reached the downloader")
	})
	const valid = `{"port":40000}`
	const jsonType = "application/json"
	for _, tc := range []struct {
		body, contentType, site, origin string
		want                            int
	}{
		{valid, "", "", "", 415},
		{valid, "text/plain", "", "", 415},
		{valid, jsonType, "cross-site", "", 403},
		{valid, jsonType, "same-site", "", 403},
		{valid, jsonType, "", "https://other.invalid", 403},
		{valid, jsonType, "", "https://deck.local:8444", 403},
		{valid, jsonType, "", "null", 403},
		{valid, jsonType, "same-origin", "https://other.invalid", 403},
		{`{"port":0}`, jsonType, "", "", 400},
		{`{"port":-1}`, jsonType, "", "", 400},
		{`{"port":65536}`, jsonType, "", "", 400},
		{`{"port":"40000"}`, jsonType, "", "", 400},
		{`{"port":1.5}`, jsonType, "", "", 400},
		{`{"port":null}`, jsonType, "", "", 400},
		{`{"Port":40000}`, jsonType, "", "", 400},
		{`{"port":1,"port":40000}`, jsonType, "", "", 400},
		{`{"port":40000,"host":"other"}`, jsonType, "", "", 400},
		{valid + "{}", jsonType, "", "", 400},
		{valid + strings.Repeat(" ", 1024), jsonType, "", "", 400},
	} {
		for _, suffix := range []string{"", "/check"} {
			req := httptest.NewRequest("POST", "https://deck.local:8443"+proxyRoute+suffix, strings.NewReader(tc.body))
			req.Header.Set("Authorization", "Bearer active")
			req.Header.Set("Content-Type", tc.contentType)
			if tc.site != "" {
				req.Header.Set("Sec-Fetch-Site", tc.site)
			}
			if tc.origin != "" {
				req.Header.Set("Origin", tc.origin)
			}
			w := httptest.NewRecorder()
			router.ServeHTTP(w, req)
			if w.Code != tc.want {
				t.Errorf("invalid request %+v: status %d, want %d", tc, w.Code, tc.want)
			}
		}
	}
}

func TestProxyErrorResponsesAreSanitized(t *testing.T) {
	t.Parallel()
	for _, status := range []int{400, 500, 503} {
		router := proxyTestRouter(t, func(w http.ResponseWriter, _ *http.Request) {
			http.Error(w, "internal-service-detail", status)
		})
		for _, suffix := range []string{"", "/check"} {
			req := httptest.NewRequest("POST", proxyRoute+suffix, strings.NewReader(`{"port":40000}`))
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer active")
			w := httptest.NewRecorder()
			router.ServeHTTP(w, req)
			if w.Code != status || strings.Contains(w.Body.String(), "internal-service-detail") {
				t.Errorf("status %d: unexpected response %d %q", status, w.Code, w.Body)
			}
		}
	}
}
