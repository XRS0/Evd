package torrent

import (
	"errors"
	"io"
	"slices"
	"strings"
	"testing"

	domain "evd/internal/domain/torrent"
)

type stubGateway struct {
	enabled bool
	items   []domain.Info

	lastID          int
	lastFileIndex   int
	lastFileIndexes []int
	lastRatio       float64
	lastTitle       string

	startErr  error
	stopErr   error
	selectErr error
	focusErr  error
}

func (s *stubGateway) Enabled() bool { return s.enabled }

func (s *stubGateway) List() ([]domain.Info, error) { return s.items, nil }

func (s *stubGateway) AddTorrent(_ string, displayName string) error {
	s.lastTitle = displayName
	return nil
}

func (s *stubGateway) Start(id int) error {
	s.lastID = id
	return s.startErr
}

func (s *stubGateway) Stop(id int) error {
	s.lastID = id
	return s.stopErr
}

func (s *stubGateway) Remove(id int) error {
	s.lastID = id
	return nil
}
func (s *stubGateway) SelectFile(id, fileIndex int) error {
	s.lastID = id
	s.lastFileIndex = fileIndex
	return s.selectErr
}

func (s *stubGateway) SelectFiles(id int, fileIndexes []int) error {
	s.lastID = id
	s.lastFileIndexes = fileIndexes
	return s.selectErr
}

func (s *stubGateway) SetSequentialDownload(_ int, _ bool) error { return nil }

func (s *stubGateway) SetStreamingFocus(id, fileIndex int, positionRatio float64) error {
	s.lastID = id
	s.lastFileIndex = fileIndex
	s.lastRatio = positionRatio
	return s.focusErr
}

func TestListOrdersNewestFirstWithIDTieBreaker(t *testing.T) {
	gateway := &stubGateway{items: []domain.Info{
		{ID: 9, AddedDate: 0},
		{ID: 4, AddedDate: 200},
		{ID: 8, AddedDate: 100},
		{ID: 5, AddedDate: 200},
	}}
	items, err := NewService(gateway).List()
	if err != nil {
		t.Fatal(err)
	}
	wantIDs := []int{5, 4, 8, 9}
	for index, want := range wantIDs {
		if items[index].ID != want {
			t.Fatalf("position %d: id=%d, want %d", index, items[index].ID, want)
		}
	}
}

func TestRemoveRejectsInvalidTargetAndDisabledGateway(t *testing.T) {
	for _, test := range []struct {
		enabled bool
		id      int
	}{
		{true, 0},
		{true, -1},
		{false, 2},
	} {
		gateway := &stubGateway{enabled: test.enabled}
		if err := NewService(gateway).Remove(test.id); err == nil {
			t.Fatalf("Remove(%d), enabled=%v: expected error", test.id, test.enabled)
		}
		if gateway.lastID != 0 {
			t.Fatal("invalid removal reached gateway")
		}
	}
}

func TestSetStreamingFocus_UsesPlaybackRatio(t *testing.T) {
	gw := &stubGateway{enabled: true}
	svc := NewService(gw)

	if err := svc.SetStreamingFocus(4, 2, 45, 90); err != nil {
		t.Fatalf("expected no error, got %v", err)
	}
	if gw.lastID != 4 || gw.lastFileIndex != 2 {
		t.Fatalf("unexpected target: id=%d fileIndex=%d", gw.lastID, gw.lastFileIndex)
	}
	if gw.lastRatio != 0.5 {
		t.Fatalf("expected ratio 0.5, got %.4f", gw.lastRatio)
	}
}

func TestStart_RejectsInvalidTorrentID(t *testing.T) {
	gw := &stubGateway{enabled: true}
	svc := NewService(gw)

	if err := svc.Start(0); err == nil {
		t.Fatalf("expected error for invalid torrent id")
	}
}

func TestStart_RequiresEnabledGateway(t *testing.T) {
	gw := &stubGateway{enabled: false}
	svc := NewService(gw)

	if err := svc.Start(2); err == nil {
		t.Fatalf("expected configuration error when gateway is disabled")
	}
}

func TestStart_PropagatesGatewayError(t *testing.T) {
	expected := errors.New("upstream start failed")
	gw := &stubGateway{enabled: true, startErr: expected}
	svc := NewService(gw)

	err := svc.Start(3)
	if !errors.Is(err, expected) {
		t.Fatalf("expected propagated error %v, got %v", expected, err)
	}
	if gw.lastID != 3 {
		t.Fatalf("expected start to target id=3, got %d", gw.lastID)
	}
}

func TestStop_RejectsInvalidTorrentID(t *testing.T) {
	gw := &stubGateway{enabled: true}
	svc := NewService(gw)

	if err := svc.Stop(0); err == nil {
		t.Fatalf("expected error for invalid torrent id")
	}
}

func TestStop_RequiresEnabledGateway(t *testing.T) {
	gw := &stubGateway{enabled: false}
	svc := NewService(gw)

	if err := svc.Stop(2); err == nil {
		t.Fatalf("expected configuration error when gateway is disabled")
	}
}

func TestStop_PropagatesGatewayError(t *testing.T) {
	expected := errors.New("upstream stop failed")
	gw := &stubGateway{enabled: true, stopErr: expected}
	svc := NewService(gw)

	err := svc.Stop(4)
	if !errors.Is(err, expected) {
		t.Fatalf("expected propagated error %v, got %v", expected, err)
	}
	if gw.lastID != 4 {
		t.Fatalf("expected stop to target id=4, got %d", gw.lastID)
	}
}

func TestSelectFile_TargetsOneTorrentFile(t *testing.T) {
	gw := &stubGateway{enabled: true}
	svc := NewService(gw)

	if err := svc.SelectFile(9, 3); err != nil {
		t.Fatalf("expected no error, got %v", err)
	}
	if gw.lastID != 9 || gw.lastFileIndex != 3 {
		t.Fatalf("unexpected target: id=%d fileIndex=%d", gw.lastID, gw.lastFileIndex)
	}
}

func TestSelectFile_RejectsInvalidTarget(t *testing.T) {
	gw := &stubGateway{enabled: true}
	svc := NewService(gw)

	if err := svc.SelectFile(0, 1); err == nil {
		t.Fatal("expected invalid torrent id error")
	}
	if err := svc.SelectFile(2, -1); err == nil {
		t.Fatal("expected invalid file index error")
	}
}

func TestSelectFile_PropagatesGatewayError(t *testing.T) {
	expected := errors.New("selection failed")
	gw := &stubGateway{enabled: true, selectErr: expected}
	svc := NewService(gw)

	if err := svc.SelectFile(5, 2); !errors.Is(err, expected) {
		t.Fatalf("expected propagated error %v, got %v", expected, err)
	}
}

func TestSelectFilesValidatesSelectionBeforeDispatch(t *testing.T) {
	for _, tc := range []struct {
		id      int
		indexes []int
	}{
		{0, []int{0}}, {-1, []int{0}}, {2, nil}, {2, []int{}},
		{2, []int{0, -1}}, {2, []int{3, 0, 3}},
	} {
		gateway := &stubGateway{enabled: true}
		err := NewService(gateway).SelectFiles(tc.id, tc.indexes)
		if !errors.Is(err, domain.ErrInvalidSelection) || gateway.lastFileIndexes != nil {
			t.Errorf("SelectFiles(%d, %v): err=%v, forwarded=%v", tc.id, tc.indexes, err, gateway.lastFileIndexes)
		}
	}
	disabled := &stubGateway{}
	if err := NewService(disabled).SelectFiles(2, []int{0}); err == nil || disabled.lastID != 0 {
		t.Fatal("disabled gateway accepted selection")
	}
}

func TestSelectFilesForwardsEntireSetAndPropagatesFailure(t *testing.T) {
	want := []int{5, 0, 3}
	failure := errors.New("selection failed")
	gateway := &stubGateway{enabled: true, selectErr: failure}
	err := NewService(gateway).SelectFiles(8, want)
	if !errors.Is(err, failure) || gateway.lastID != 8 || !slices.Equal(gateway.lastFileIndexes, want) {
		t.Fatalf("SelectFiles returned %v, forwarded %d, %v", err, gateway.lastID, gateway.lastFileIndexes)
	}
}

func TestSetStreamingFocus_ClampsInvalidRatio(t *testing.T) {
	gw := &stubGateway{enabled: true}
	svc := NewService(gw)

	if err := svc.SetStreamingFocus(7, 1, 10, 0); err != nil {
		t.Fatalf("expected no error, got %v", err)
	}
	if gw.lastRatio != 0 {
		t.Fatalf("expected ratio 0 for unknown duration, got %.4f", gw.lastRatio)
	}

	if err := svc.SetStreamingFocus(7, 1, 300, 10); err != nil {
		t.Fatalf("expected no error, got %v", err)
	}
	if gw.lastRatio != 1 {
		t.Fatalf("expected ratio 1 for overflow, got %.4f", gw.lastRatio)
	}
}

func TestSetStreamingFocus_RejectsInvalidTarget(t *testing.T) {
	gw := &stubGateway{enabled: true}
	svc := NewService(gw)

	if err := svc.SetStreamingFocus(0, 1, 5, 10); err == nil {
		t.Fatalf("expected error for invalid torrent id")
	}
	if err := svc.SetStreamingFocus(2, -1, 5, 10); err == nil {
		t.Fatalf("expected error for invalid file index")
	}
}

func TestSetStreamingFocus_RequiresEnabledGateway(t *testing.T) {
	gw := &stubGateway{enabled: false}
	svc := NewService(gw)

	if err := svc.SetStreamingFocus(2, 1, 5, 10); err == nil {
		t.Fatalf("expected configuration error when gateway is disabled")
	}
}

func TestSetStreamingFocus_PropagatesGatewayError(t *testing.T) {
	expected := errors.New("upstream failed")
	gw := &stubGateway{enabled: true, focusErr: expected}
	svc := NewService(gw)

	err := svc.SetStreamingFocus(3, 0, 5, 10)
	if !errors.Is(err, expected) {
		t.Fatalf("expected propagated error %v, got %v", expected, err)
	}
}

func TestAddTorrent_RejectsEmptyPayload(t *testing.T) {
	gw := &stubGateway{enabled: true}
	svc := NewService(gw)
	err := svc.AddTorrent(io.LimitReader(&emptyReader{}, 0), "")
	if err == nil {
		t.Fatalf("expected error for empty payload")
	}
}

func TestAddTorrent_TrimsOptionalDisplayName(t *testing.T) {
	gw := &stubGateway{enabled: true}
	svc := NewService(gw)

	err := svc.AddTorrent(io.LimitReader(strings.NewReader("torrent-data"), 64), "  My Title  ")
	if err != nil {
		t.Fatalf("expected no error, got %v", err)
	}
	if gw.lastTitle != "My Title" {
		t.Fatalf("expected trimmed title, got %q", gw.lastTitle)
	}
}

func TestAddTorrent_RejectsTooLongDisplayName(t *testing.T) {
	gw := &stubGateway{enabled: true}
	svc := NewService(gw)

	err := svc.AddTorrent(io.LimitReader(strings.NewReader("torrent-data"), 64), strings.Repeat("a", maxDisplayNameLength+1))
	if err == nil {
		t.Fatalf("expected error for long display name")
	}
}

type emptyReader struct{}

func (r *emptyReader) Read(_ []byte) (int, error) { return 0, io.EOF }
