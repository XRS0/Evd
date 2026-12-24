package ytdlp

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func testSelector(t *testing.T, allowed, state string) *ProxySelector {
	t.Helper()
	d, err := NewDownloader("yt-dlp", "socks5h://youtube-vpn:40000", "http://youtube-pot-provider:4416")
	if err != nil {
		t.Fatal(err)
	}
	s, err := NewProxySelector(d, allowed, state)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestProxyAllowlist(t *testing.T) {
	s := testSelector(t, "", "")
	if got := s.Settings(); got.Port != 40000 || !slices.Equal(got.Ports, []int{40000}) {
		t.Fatalf("default: %+v", got)
	}
	for _, invalid := range []string{"0,40000", "65536,40000", "1081", "40000,", "40000,host:1081"} {
		if _, err := NewProxySelector(s.base, invalid, ""); err == nil {
			t.Errorf("accepted invalid allowlist %q", invalid)
		}
	}
	s.check = func(context.Context, *http.Client) error {
		t.Fatal("attempted network access outside the allowlist")
		return nil
	}
	for _, save := range []bool{false, true} {
		if _, err := s.Check(context.Background(), 1081, save); !errors.Is(err, ErrProxyPort) {
			t.Fatalf("disallowed port: %v", err)
		}
	}
}

func TestProxySelectionIsCheckedPinnedAndPersisted(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "state", "proxy.json")
	ports := "1081, 1080,40000,1081"
	s := testSelector(t, ports, path)
	old := s.Current().(*Downloader)
	calls := 0
	s.check = func(ctx context.Context, client *http.Client) error {
		calls++
		deadline, ok := ctx.Deadline()
		if !ok || time.Until(deadline) > 7*time.Second {
			t.Fatal("missing proxy check deadline")
		}
		proxy, err := client.Transport.(*http.Transport).Proxy(nil)
		if err != nil || proxy.Host != "youtube-vpn:1081" {
			t.Fatalf("proxy: %v, %v", proxy, err)
		}
		return nil
	}
	got, err := s.Check(ctx, 1081, false)
	if err != nil || got.Port != 1081 || !slices.Equal(got.Ports, []int{1081, 1080, 40000}) {
		t.Fatalf("check: %+v, %v", got, err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) || s.Settings().Port != 40000 {
		t.Fatal("check-only request changed settings")
	}
	if _, err := s.Check(ctx, 1081, true); err != nil || calls != 2 {
		t.Fatalf("save must re-check the proxy: %d calls, %v", calls, err)
	}
	current := s.Current().(*Downloader)
	if old.proxyAddress != "youtube-vpn:40000" || current.proxyAddress != "youtube-vpn:1081" || old.potProviderURL != current.potProviderURL {
		t.Fatalf("unexpected downloader settings: %v, %v", old, current)
	}
	s.check = func(context.Context, *http.Client) error { return errors.New("unavailable") }
	if _, err := s.Check(ctx, 1080, true); !errors.Is(err, ErrProxyUnavailable) || s.Settings().Port != 1081 {
		t.Fatalf("unavailable proxy changed live settings: %v", err)
	}
	if got := testSelector(t, ports, path).Settings().Port; got != 1081 {
		t.Fatalf("restored port: %d", got)
	}
	if got := testSelector(t, "1080,40000", path).Settings().Port; got != 40000 {
		t.Fatalf("restored a removed port: %d", got)
	}
}

func TestProxyWriteFailurePreservesLiveSettings(t *testing.T) {
	path := filepath.Join(t.TempDir(), "proxy.json")
	s := testSelector(t, "1081,40000", path)
	s.check = func(context.Context, *http.Client) error { return nil }
	if err := os.Mkdir(path, 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Check(context.Background(), 1081, true); !errors.Is(err, ErrProxyState) || s.Settings().Port != 40000 {
		t.Fatalf("failed persistence changed selection: %v", err)
	}
	if entries, err := os.ReadDir(filepath.Dir(path)); err != nil || len(entries) != 1 {
		t.Fatalf("temporary files after failed save: %v, %v", entries, err)
	}
}

// A local SOCKS5 endpoint terminates TLS itself. No YouTube connection or
// external DNS lookup is needed, and an IP instead of a hostname fails the test.
type socksListener struct {
	net.Listener
	t *testing.T
}

func (l socksListener) Accept() (net.Conn, error) {
	conn, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
	for _, step := range []struct{ request, response string }{
		{"\x05\x01\x00", "\x05\x00"},
		{"\x05\x01\x00\x03\x0fwww.youtube.com\x01\xbb", "\x05\x00\x00\x01\x7f\x00\x00\x01\x01\xbb"},
	} {
		buf := make([]byte, len(step.request))
		if _, err := io.ReadFull(conn, buf); err != nil || string(buf) != step.request {
			l.t.Errorf("unexpected SOCKS5 request: %q, %v", buf, err)
			conn.Close()
			return nil, errors.New("invalid request")
		}
		if _, err := io.WriteString(conn, step.response); err != nil {
			conn.Close()
			return nil, err
		}
	}
	return conn, nil
}

func TestYouTubeCheckUsesSOCKSRemoteDNSAndRequiresHTTPS204(t *testing.T) {
	for _, status := range []int{204, 200, 302, 503} {
		status := status
		t.Run(http.StatusText(status), func(t *testing.T) {
			server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.TLS == nil || r.Method != http.MethodGet || r.Host != "www.youtube.com" || r.URL.RequestURI() != "/generate_204" {
					t.Errorf("unexpected HTTPS request: %s %s %s", r.Method, r.Host, r.URL)
				}
				w.Header().Set("Location", "/redirect")
				w.WriteHeader(status)
			}))
			server.Listener = socksListener{server.Listener, t}
			server.StartTLS()
			defer server.Close()
			client := proxyClient(strings.TrimPrefix(server.URL, "https://"))
			cfg := server.Client().Transport.(*http.Transport).TLSClientConfig.Clone()
			cfg.ServerName = "example.com" // httptest's self-signed certificate
			client.Transport.(*http.Transport).TLSClientConfig = cfg
			err := checkYouTube(context.Background(), client)
			if (err == nil) != (status == http.StatusNoContent) {
				t.Fatalf("status %d: %v", status, err)
			}
		})
	}
}
