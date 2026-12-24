package http

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	torrentapp "evd/internal/application/torrent"
	"evd/internal/domain/torrent"
)

type selectionGateway struct {
	torrentapp.Gateway
	enabled bool
	id      int
	indexes []int
	err     error
}

func (g *selectionGateway) Enabled() bool { return g.enabled }

func (g *selectionGateway) SelectFiles(id int, indexes []int) error {
	g.id, g.indexes = id, indexes
	return g.err
}

func TestSelectFilesRouteRequiresAuthAndValidInput(t *testing.T) {
	const route = "/api/torrent/select-files"
	const valid = `{"torrentId":17,"fileIndexes":[2,0]}`
	gw := &selectionGateway{enabled: true}
	router := NewRouter(&Handler{torrents: torrentapp.NewService(gw), auth: proxyTestAuth{}}, t.TempDir())
	send := func(token, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodPost, route, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		if token != "" {
			r.AddCookie(&http.Cookie{Name: sessionCookieName, Value: token})
		}
		w := httptest.NewRecorder()
		router.ServeHTTP(w, r)
		return w
	}
	for _, token := range []string{"", "expired"} {
		if w := send(token, valid); w.Code != http.StatusUnauthorized {
			t.Fatalf("unauthorized request returned %d", w.Code)
		}
	}
	for _, body := range []string{
		`{}`, `{"torrentId":17,"fileIndexes":[]}`, `{"torrentId":0,"fileIndexes":[0]}`,
		`{"torrentId":17,"fileIndexes":[null]}`, `{"torrentId":17,"fileIndexes":[1,-2]}`,
		`{"torrentId":17,"fileIndexes":[1,1]}`, `{"torrentId":17,"fileIndexes":[1.2]}`,
		`{"torrentId":17,"fileIndex":1}`, valid + "{}",
	} {
		if w := send("active", body); w.Code != http.StatusBadRequest {
			t.Errorf("body %q returned %d", body, w.Code)
		}
	}
	gw.enabled = false
	if w := send("active", valid); w.Code != http.StatusServiceUnavailable {
		t.Errorf("disabled gateway returned %d", w.Code)
	}
	if gw.indexes != nil {
		t.Fatal("invalid request reached the torrent gateway")
	}
	gw.enabled = true
	w := send("active", valid)
	if w.Code != http.StatusOK || strings.TrimSpace(w.Body.String()) != `{"status":"downloading"}` ||
		gw.id != 17 || !slices.Equal(gw.indexes, []int{2, 0}) {
		t.Errorf("unexpected response %d %q, selection %d, %v", w.Code, w.Body, gw.id, gw.indexes)
	}
	gw.err = torrent.ErrTorrentNotFound
	if w := send("active", valid); w.Code != http.StatusBadRequest {
		t.Errorf("missing torrent returned %d", w.Code)
	}
	gw.err = errors.New("internal RPC error")
	if w := send("active", valid); w.Code != http.StatusBadGateway || strings.Contains(w.Body.String(), gw.err.Error()) {
		t.Errorf("unexpected RPC failure response %d %q", w.Code, w.Body)
	}
}
