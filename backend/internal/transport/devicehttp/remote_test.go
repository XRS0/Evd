package devicehttp

import (
	"bufio"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

const (
	browserKey    = "abcdef0123456789abcdef0123456789"
	movieID       = "8492ef72-94ec-4467-931c-3750888c01b5"
	secondMovieID = "abbadabbad1234567890123456789012"
)

func (f fixture) subscribe(t *testing.T, account, endpoint string) *stream {
	t.Helper()
	res := f.request(t, account, "GET", endpoint, "", 200)
	if res.Header.Get("Content-Type") != "text/event-stream" || res.Header.Get("X-Accel-Buffering") != "no" {
		t.Fatal("expected an unbuffered SSE response")
	}
	scanner := bufio.NewScanner(res.Body)
	scanner.Buffer(nil, 1<<20)
	return &stream{body: res.Body, scanner: scanner}
}

func (f fixture) receiver(t *testing.T, account string) (*stream, event) {
	t.Helper()
	s := f.subscribe(t, account, "events?name=TV&clientKey="+browserKey)
	hello := s.next(t)
	if hello.Type != "hello" || !validID(hello.ID) || !validID(hello.Token) || hello.ID == hello.Token {
		t.Fatalf("invalid receiver registration: %+v", hello)
	}
	if !s.scanner.Scan() || s.scanner.Text() != "" || !s.scanner.Scan() || s.scanner.Text() != "retry: 750" {
		t.Fatal("receiver missing reconnect interval")
	}
	return s, hello
}

func (f fixture) post(t *testing.T, account, endpoint string, data map[string]any, status int) {
	t.Helper()
	body, err := json.Marshal(data)
	if err != nil {
		t.Fatal(err)
	}
	f.request(t, account, "POST", endpoint, string(body), status).Body.Close()
}

func sampleState() map[string]any {
	return map[string]any{
		"mediaId": movieID, "title": "Сериал", "status": "playing", "position": 12.5, "duration": 600,
		"volume": 0.5, "muted": false, "audioIndex": 0, "episodeIndex": 7,
		"audioTracks": []any{map[string]any{"index": 0, "label": "Озвучка"}, map[string]any{"index": 2, "label": "English"}},
		"episodes":    []any{map[string]any{"index": 7, "label": "Серия 1"}, map[string]any{"index": 9, "label": "Серия 2"}},
	}
}

func report(hello event, state map[string]any) map[string]any {
	return map[string]any{"targetId": hello.ID, "token": hello.Token, "state": state}
}

func expectObserve(t *testing.T, s *stream, active bool) {
	t.Helper()
	if got := s.next(t); got.Type != "observe" || got.Active == nil || *got.Active != active {
		t.Fatalf("expected observe=%v, got %+v", active, got)
	}
}

func TestWatchReportsOnlyLiveStateAndObservesFirstAndLastPhone(t *testing.T) {
	f := setup(t, 0)
	tv, hello := f.receiver(t, "a")
	first := f.subscribe(t, "a", "watch?targetId="+hello.ID)
	if !first.scanner.Scan() || !strings.HasPrefix(first.scanner.Text(), ":") {
		t.Fatal("watch fabricated a report before the player replied")
	}
	expectObserve(t, tv, true)
	state := sampleState()
	state["trackStatus"] = "preparing"
	f.post(t, "a", "state", report(hello, state), 204)
	second := f.subscribe(t, "a", "watch?targetId="+hello.ID)
	for _, phone := range []*stream{first, second} {
		frame := phone.next(t)
		if frame.Type != "state" || frame.Token != "" || frame.State == nil || frame.State.MediaID != movieID || frame.State.TrackStatus != "preparing" || *frame.State.Position != 12.5 || *frame.State.AudioIndex != 0 || *frame.State.EpisodeIndex != 7 {
			t.Fatalf("initial report wrong: %+v", frame)
		}
	}
	first.body.Close()
	state["status"] = "paused"
	state["trackStatus"] = "failed"
	f.post(t, "a", "state", report(hello, state), 204)
	if next := second.next(t); next.Type != "state" || next.State.Status != "paused" || next.State.TrackStatus != "failed" {
		t.Fatalf("missing paused state: %+v", next)
	}
	f.post(t, "a", "play", map[string]any{"targetId": hello.ID, "path": video, "position": 1.5}, 202)
	if cast := tv.next(t); cast.Type != "play" || cast.Path != video || *cast.Position != 1.5 {
		t.Fatalf("cast during watch: %+v", cast)
	}
	second.body.Close()
	expectObserve(t, tv, false)
	f.post(t, "a", "state", report(hello, state), 204)
	f.post(t, "a", "control", map[string]any{"targetId": hello.ID, "mediaId": movieID, "action": "play"}, 409)
	again := f.subscribe(t, "a", "watch?targetId="+hello.ID)
	expectObserve(t, tv, true)
	idle := map[string]any{"mediaId": "", "title": "", "status": "idle", "position": 0, "duration": 0, "volume": 0, "muted": false, "audioIndex": nil, "episodeIndex": nil, "audioTracks": []any{}, "episodes": []any{}}
	f.post(t, "a", "state", report(hello, idle), 204)
	if frame := again.next(t); frame.Type != "state" || frame.State.Status != "idle" || frame.State.MediaID != "" {
		t.Fatalf("old paused frame leaked into new observation: %+v", frame)
	}
}

func TestReplacingAReceiverRotatesItsTokenAndTransfersWatchers(t *testing.T) {
	f := setup(t, 0)
	tv, old := f.receiver(t, "a")
	phone := f.subscribe(t, "a", "watch?targetId="+old.ID)
	expectObserve(t, tv, true)
	f.post(t, "a", "state", report(old, sampleState()), 204)
	phone.next(t)
	replacement, fresh := f.receiver(t, "a")
	if fresh.ID != old.ID || fresh.Token == old.Token {
		t.Fatal("device identity changed or connection token was reused")
	}
	expectObserve(t, replacement, true)
	for tv.scanner.Scan() {
		if strings.HasPrefix(tv.scanner.Text(), "data:") {
			t.Fatal("old receiver still receiving events")
		}
	}
	if tv.scanner.Err() != nil {
		t.Fatal(tv.scanner.Err())
	}
	if got := f.list(t, "a"); len(got) != 1 || got[0].ID != fresh.ID {
		t.Fatal(got)
	}
	f.post(t, "a", "state", report(old, sampleState()), 403)
	f.post(t, "a", "control", map[string]any{"targetId": fresh.ID, "mediaId": movieID, "action": "pause"}, 409)
	changed := sampleState()
	changed["mediaId"] = secondMovieID
	f.post(t, "a", "state", report(fresh, changed), 204)
	if got := phone.next(t); got.Type != "state" || got.State.MediaID != secondMovieID {
		t.Fatalf("observer lost during replacement: %+v", got)
	}
	replacement.body.Close()
	if got := phone.next(t); got.Type != "offline" {
		t.Fatalf("disconnect not reported: %+v", got)
	}
	if got := f.subscribe(t, "a", "watch?targetId="+old.ID).next(t); got.Type != "offline" {
		t.Fatal("missing device not offline")
	}
	f.post(t, "a", "state", report(fresh, changed), 404)
	f.post(t, "a", "control", map[string]any{"targetId": old.ID, "mediaId": secondMovieID, "action": "play"}, 404)
	_, newSession := f.receiver(t, "a")
	if newSession.ID != old.ID || newSession.Token == fresh.Token {
		t.Fatal("stable ID or token rotation broken after disconnect")
	}
}

func TestRemoteAccessIsAccountScopedAndDoesNotExposeTokens(t *testing.T) {
	f := setup(t, 0)
	_, a := f.receiver(t, "a")
	_, b := f.receiver(t, "b")
	if a.ID == b.ID {
		t.Fatal("client key linked across accounts")
	}
	for _, account := range []string{"a", "b"} {
		got := f.list(t, account)
		if len(got) != 1 || got[0].Name != "TV" {
			t.Fatal(got)
		}
	}
	if offline := f.subscribe(t, "b", "watch?targetId="+a.ID).next(t); offline.Type != "offline" || offline.State != nil {
		t.Fatal("foreign device exposed")
	}
	f.post(t, "b", "state", report(a, sampleState()), 404)
	f.post(t, "b", "control", map[string]any{"targetId": a.ID, "mediaId": movieID, "action": "pause"}, 404)
	forged := a
	forged.Token = b.Token
	f.post(t, "a", "state", report(forged, sampleState()), 403)
	for _, ep := range []string{"state", "control"} {
		f.request(t, "", "POST", ep, "{}", 401)
		f.request(t, "a", "GET", ep, "", 405)
	}
	f.request(t, "", "GET", "watch?targetId="+a.ID, "", 401)
	f.request(t, "a", "POST", "watch", "{}", 405)
	f.request(t, "a", "GET", "watch?targetId=bad", "", 400)
	for _, key := range []string{"", "x", strings.ToUpper(browserKey), browserKey + "0", browserKey + "&clientKey=" + browserKey} {
		f.request(t, "a", "GET", "events?name=TV&clientKey="+key, "", 400)
	}
}

func TestControlsRequireCurrentMediaAndAdvertisedChoices(t *testing.T) {
	f := setup(t, 0)
	tv, hello := f.receiver(t, "a")
	f.subscribe(t, "a", "watch?targetId="+hello.ID)
	expectObserve(t, tv, true)
	f.post(t, "a", "state", report(hello, sampleState()), 204)
	for _, tc := range []struct {
		action string
		value  any
		want   int
	}{
		{"play", nil, 202}, {"pause", nil, 202}, {"seek", 315.25, 202}, {"seek", 0., 202}, {"seek", 600., 202},
		{"volume", 0.15, 202}, {"mute", 1., 202}, {"mute", 0., 202}, {"audio", 0., 202}, {"audio", 2., 202}, {"episode", 9., 202},
		{"stop", nil, 400}, {"play", 1., 400}, {"pause", false, 400}, {"seek", -1., 400}, {"seek", 600.1, 400},
		{"volume", 1.01, 400}, {"volume", -0.1, 400}, {"volume", nil, 400}, {"mute", 0.5, 400}, {"mute", true, 400},
		{"audio", 1., 400}, {"audio", 0.5, 400}, {"episode", 2., 400}, {"episode", "9", 400}, {"episode", nil, 400},
	} {
		command := map[string]any{"targetId": hello.ID, "mediaId": movieID, "action": tc.action}
		if tc.value != nil {
			command["value"] = tc.value
		}
		f.post(t, "a", "control", command, tc.want)
		if tc.want == 202 {
			got := tv.next(t)
			if got.Type != "control" || got.MediaID != movieID || got.Action != tc.action || (got.Value == nil) != (tc.value == nil) || (got.Value != nil && *got.Value != tc.value) {
				t.Fatalf("bad command %v: %+v", command, got)
			}
		}
	}
	f.post(t, "a", "control", map[string]any{"targetId": hello.ID, "mediaId": movieID, "action": "mute", "value": nil}, 400)
	f.post(t, "a", "control", map[string]any{"targetId": hello.ID, "mediaId": "not-an-id", "action": "play"}, 400)
	newer := sampleState()
	newer["mediaId"] = secondMovieID
	f.post(t, "a", "state", report(hello, newer), 204)
	f.post(t, "a", "control", map[string]any{"targetId": hello.ID, "mediaId": movieID, "action": "play"}, 409)
	f.post(t, "a", "control", map[string]any{"targetId": hello.ID, "mediaId": secondMovieID, "action": "pause"}, 202)
	if got := tv.next(t); got.MediaID != secondMovieID || got.Action != "pause" {
		t.Fatal("stale or invalid command reached TV")
	}
}

func TestInvalidReportsCannotReplaceTheLastValidState(t *testing.T) {
	f := setup(t, 0)
	tv, hello := f.receiver(t, "a")
	f.subscribe(t, "a", "watch?targetId="+hello.ID)
	expectObserve(t, tv, true)
	f.post(t, "a", "state", report(hello, sampleState()), 204)
	choices := func(n int) []any {
		items := make([]any, n)
		for i := range items {
			items[i] = map[string]any{"index": i, "label": fmt.Sprint(i)}
		}
		return items
	}
	for _, change := range []struct {
		key   string
		value any
	}{
		{"mediaId", ""}, {"title", strings.Repeat("ё", 513)}, {"title", "bad\nname"}, {"status", "idle"}, {"status", "unknown"},
		{"trackStatus", "unknown"}, {"position", -1}, {"duration", maxSeconds + 1}, {"volume", 1.1}, {"volume", nil}, {"muted", nil},
		{"episodes", choices(513)}, {"audioTracks", choices(129)}, {"audioTracks", nil}, {"audioIndex", 9}, {"episodeIndex", 1},
		{"audioTracks", []any{map[string]any{"index": 0, "label": "a"}, map[string]any{"index": 0, "label": "b"}}},
		{"episodes", []any{map[string]any{"index": 7, "label": strings.Repeat("я", 257)}}},
		{"url", "https://example.test/stream"}, {"path", "media.mp4"},
	} {
		state := sampleState()
		state[change.key] = change.value
		f.post(t, "a", "state", report(hello, state), 400)
	}
	body, _ := json.Marshal(report(hello, sampleState()))
	f.request(t, "a", "POST", "state", string(body)+" {}", 400)
	f.request(t, "a", "POST", "state", string(body)+strings.Repeat(" ", 256<<10), 400)
	phone := f.subscribe(t, "a", "watch?targetId="+hello.ID)
	if got := phone.next(t); got.Type != "state" || got.State == nil || got.State.Title != "Сериал" {
		t.Fatalf("previous state was lost: %+v", got)
	}
}
