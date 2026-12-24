package watchparty

import (
	"encoding/json"
	"fmt"
	"math"
	"testing"
	"time"
)

func TestMaterializePosition(t *testing.T) {
	t.Parallel()

	state := RoomPlaybackState{
		RoomID:            "hub-1",
		VideoPath:         "movie.mp4",
		Status:            StatusPlaying,
		BasePositionSec:   10,
		PlaybackRate:      1.25,
		StateVersion:      4,
		ServerTimestampMs: 1_000,
	}

	got := materializePosition(state, 5_000)
	want := 15.0
	if got != want {
		t.Fatalf("materializePosition() = %.3f, want %.3f", got, want)
	}
}

func TestMaterializePositionPausedDoesNotAdvance(t *testing.T) {
	t.Parallel()

	state := RoomPlaybackState{
		RoomID:            "hub-1",
		Status:            StatusPaused,
		BasePositionSec:   42.5,
		PlaybackRate:      1,
		ServerTimestampMs: 1_000,
	}

	got := materializePosition(state, 9_000)
	if got != 42.5 {
		t.Fatalf("materializePosition() paused = %.3f, want %.3f", got, 42.5)
	}
}

func TestReducePlaybackCommandSeekWhilePlaying(t *testing.T) {
	t.Parallel()

	prev := RoomPlaybackState{
		RoomID:            "hub-1",
		VideoPath:         "movie.mp4",
		Status:            StatusPlaying,
		BasePositionSec:   15,
		PlaybackRate:      1,
		StateVersion:      2,
		ServerTimestampMs: 1_000,
		ControllerUserID:  "owner",
	}

	next, changed, err := reducePlaybackCommand(prev, ControlInput{
		Action:      ActionSeek,
		CurrentTime: 88,
	}, 4_000, "user-2")
	if err != nil {
		t.Fatalf("reducePlaybackCommand() error = %v", err)
	}
	if !changed {
		t.Fatal("reducePlaybackCommand() changed = false, want true")
	}
	if next.BasePositionSec != 88 {
		t.Fatalf("next.BasePositionSec = %.3f, want 88", next.BasePositionSec)
	}
	if next.Status != StatusPlaying {
		t.Fatalf("next.Status = %s, want %s", next.Status, StatusPlaying)
	}
	if next.StateVersion != 3 {
		t.Fatalf("next.StateVersion = %d, want 3", next.StateVersion)
	}
	if next.ServerTimestampMs != 4_000 {
		t.Fatalf("next.ServerTimestampMs = %d, want 4000", next.ServerTimestampMs)
	}
	if next.ControllerUserID != "user-2" {
		t.Fatalf("next.ControllerUserID = %s, want user-2", next.ControllerUserID)
	}
}

func TestReducePlaybackCommandPauseMaterializesPosition(t *testing.T) {
	t.Parallel()

	prev := RoomPlaybackState{
		RoomID:            "hub-1",
		VideoPath:         "movie.mp4",
		Status:            StatusPlaying,
		BasePositionSec:   5,
		PlaybackRate:      1.5,
		StateVersion:      7,
		ServerTimestampMs: 2_000,
	}

	next, changed, err := reducePlaybackCommand(prev, ControlInput{
		Action: ActionPause,
	}, 6_000, "user-9")
	if err != nil {
		t.Fatalf("reducePlaybackCommand() error = %v", err)
	}
	if !changed {
		t.Fatal("reducePlaybackCommand() changed = false, want true")
	}
	if next.Status != StatusPaused {
		t.Fatalf("next.Status = %s, want %s", next.Status, StatusPaused)
	}
	if next.BasePositionSec != 11 {
		t.Fatalf("next.BasePositionSec = %.3f, want 11", next.BasePositionSec)
	}
	if next.StateVersion != 8 {
		t.Fatalf("next.StateVersion = %d, want 8", next.StateVersion)
	}
}

func TestReducePlaybackCommandChangeRateMaterializesBase(t *testing.T) {
	t.Parallel()

	prev := RoomPlaybackState{
		RoomID:            "hub-1",
		VideoPath:         "movie.mp4",
		Status:            StatusPlaying,
		BasePositionSec:   10,
		PlaybackRate:      1,
		StateVersion:      3,
		ServerTimestampMs: 1_000,
	}

	next, changed, err := reducePlaybackCommand(prev, ControlInput{
		Action:       ActionChangeRate,
		PlaybackRate: 1.5,
	}, 3_000, "user-5")
	if err != nil {
		t.Fatalf("reducePlaybackCommand() error = %v", err)
	}
	if !changed {
		t.Fatal("reducePlaybackCommand() changed = false, want true")
	}
	if next.BasePositionSec != 12 {
		t.Fatalf("next.BasePositionSec = %.3f, want 12", next.BasePositionSec)
	}
	if next.PlaybackRate != 1.5 {
		t.Fatalf("next.PlaybackRate = %.3f, want 1.5", next.PlaybackRate)
	}
}

func TestControlRejectsStaleExpectedVersion(t *testing.T) {
	t.Parallel()

	service := NewService()
	hub, err := service.CreateHub("owner", "Owner", "movie.mp4", 0, false)
	if err != nil {
		t.Fatalf("CreateHub() error = %v", err)
	}

	expected := hub.StateVersion - 1
	_, err = service.Control(hub.ID, "user-1", "User 1", ControlInput{
		Action:          ActionPlay,
		ExpectedVersion: &expected,
	})
	if err == nil {
		t.Fatal("Control() error = nil, want version conflict")
	}

	conflict, ok := err.(*VersionConflictError)
	if !ok {
		t.Fatalf("Control() error = %T, want *VersionConflictError", err)
	}
	if conflict.ActualVersion != hub.StateVersion {
		t.Fatalf("conflict.ActualVersion = %d, want %d", conflict.ActualVersion, hub.StateVersion)
	}
}

func TestSubscribeDeliversInitialSnapshotAndControlUpdates(t *testing.T) {
	t.Parallel()

	service := NewService()
	hub, err := service.CreateHub("owner", "Owner", "movie.mp4", 12, false)
	if err != nil {
		t.Fatalf("CreateHub() error = %v", err)
	}

	events, done, err := service.Subscribe(hub.ID, "user-1", "User 1")
	if err != nil {
		t.Fatalf("Subscribe() error = %v", err)
	}
	defer done()

	select {
	case event := <-events:
		if event.Type != "room_state" {
			t.Fatalf("initial event.Type = %s, want room_state", event.Type)
		}
		if event.Hub.StateVersion != 1 {
			t.Fatalf("initial event.Hub.StateVersion = %d, want 1", event.Hub.StateVersion)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for initial room snapshot")
	}

	expectedVersion := int64(1)
	if _, err := service.Control(hub.ID, "user-1", "User 1", ControlInput{
		Action:          ActionSeek,
		CurrentTime:     30,
		ExpectedVersion: &expectedVersion,
	}); err != nil {
		t.Fatalf("Control() error = %v", err)
	}

	deadline := time.After(2 * time.Second)
	for {
		select {
		case event := <-events:
			if event.Type != "room_state" || event.Hub.StateVersion != 2 {
				continue
			}
			if event.Hub.BasePositionSec != 30 {
				t.Fatalf("event.Hub.BasePositionSec = %.3f, want 30", event.Hub.BasePositionSec)
			}
			return
		case <-deadline:
			t.Fatal("timed out waiting for updated room snapshot")
		}
	}
}

func TestReducePlaybackCommandEndedAndReplay(t *testing.T) {
	t.Parallel()

	prev := RoomPlaybackState{
		RoomID:            "hub-1",
		VideoPath:         "movie.mp4",
		Status:            StatusPlaying,
		BasePositionSec:   95,
		PlaybackRate:      1.5,
		StateVersion:      7,
		ServerTimestampMs: 1_000,
		ControllerUserID:  "owner",
	}
	for _, tc := range []struct {
		name     string
		end      float64
		position float64
	}{
		{name: "bounds elapsed playback", end: 100, position: 100},
		{name: "does not jump ahead", end: 120, position: 101},
		{name: "accepts zero", end: 0, position: 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ended, changed, err := reducePlaybackCommand(prev, ControlInput{
				Action: ActionEnded, CurrentTime: tc.end,
			}, 5_000, "viewer")
			if err != nil || !changed {
				t.Fatalf("ended: changed=%v error=%v", changed, err)
			}
			if ended.Status != StatusEnded || materializePosition(ended, 30_000) != tc.position {
				t.Fatalf("ended playback did not freeze at %v: %+v", tc.position, ended)
			}
			if ended.StateVersion != 8 || ended.ServerTimestampMs != 5_000 || ended.ControllerUserID != "viewer" {
				t.Fatalf("ended transition metadata = %+v", ended)
			}

			repeated, changed, err := reducePlaybackCommand(ended, ControlInput{
				Action: ActionEnded, CurrentTime: tc.end + 1,
			}, 6_000, "other-viewer")
			if err != nil || changed || repeated != ended {
				t.Fatalf("repeated end changed canonical state: %+v, changed=%v error=%v", repeated, changed, err)
			}

			replay, changed, err := reducePlaybackCommand(ended, ControlInput{Action: ActionPlay}, 7_000, "owner")
			if err != nil || !changed {
				t.Fatalf("replay: changed=%v error=%v", changed, err)
			}
			if replay.Status != StatusPlaying || replay.BasePositionSec != 0 || materializePosition(replay, 9_000) != 3 {
				t.Fatalf("replay did not restart from zero at retained rate: %+v", replay)
			}
			if replay.StateVersion != 9 || replay.ServerTimestampMs != 7_000 || replay.ControllerUserID != "owner" {
				t.Fatalf("replay transition metadata = %+v", replay)
			}
		})
	}
}

func TestSeekAfterEndResumesFromSelectedPosition(t *testing.T) {
	t.Parallel()
	ended := RoomPlaybackState{
		Status: StatusEnded, BasePositionSec: 90, PlaybackRate: 1,
		StateVersion: 3, ServerTimestampMs: 1_000,
	}
	seeked, _, err := reducePlaybackCommand(ended, ControlInput{Action: ActionSeek, CurrentTime: 20}, 2_000, "viewer")
	if err != nil {
		t.Fatal(err)
	}
	playing, _, err := reducePlaybackCommand(seeked, ControlInput{Action: ActionPlay}, 3_000, "viewer")
	if err != nil {
		t.Fatal(err)
	}
	if playing.Status != StatusPlaying || materializePosition(playing, 4_000) != 21 {
		t.Fatalf("play after seeking an ended video lost the selected position: %+v", playing)
	}
}

func TestReducePlaybackCommandRejectsInvalidEndPosition(t *testing.T) {
	t.Parallel()

	for _, position := range []float64{-1, math.NaN(), math.Inf(1), math.Inf(-1)} {
		for _, status := range []string{StatusPlaying, StatusEnded} {
			_, changed, err := reducePlaybackCommand(RoomPlaybackState{Status: status}, ControlInput{
				Action: ActionEnded, CurrentTime: position,
			}, 1_000, "viewer")
			if err != ErrInvalidInput || changed {
				t.Fatalf("end position=%v status=%s: changed=%v error=%v", position, status, changed, err)
			}
		}
	}
}

func TestReducePlaybackCommandSameVideoResetsElapsedPlayback(t *testing.T) {
	t.Parallel()

	prev := RoomPlaybackState{
		RoomID:            "hub-1",
		VideoPath:         "movie.mp4",
		Status:            StatusPlaying,
		PlaybackRate:      1,
		StateVersion:      3,
		ServerTimestampMs: 1_000,
	}
	playing := true
	next, changed, err := reducePlaybackCommand(prev, ControlInput{
		Action: ActionVideo, VideoPath: prev.VideoPath, Playing: &playing,
	}, 5_000, "viewer")
	if err != nil || !changed {
		t.Fatalf("same-video reset: changed=%v error=%v", changed, err)
	}
	if next.StateVersion != 4 || materializePosition(next, 6_000) != 1 {
		t.Fatalf("same-video playback did not restart with a new version: %+v", next)
	}
}

func TestSlowSubscriberReceivesLatestSnapshotAndOrderedChat(t *testing.T) {
	t.Parallel()

	service := NewService()
	room, err := service.CreateHub("owner", "Owner", "movie.mp4", 0, false)
	if err != nil {
		t.Fatal(err)
	}
	events, done, err := service.Subscribe(room.ID, "viewer", "Viewer")
	if err != nil {
		t.Fatal(err)
	}
	defer done()

	// Leave the consumer idle through enough events to overflow its queue.
	var messageIDs []string
	for i := 0; i < 40; i++ {
		event, err := service.Chat(room.ID, "viewer", "Viewer", fmt.Sprintf("message %d", i))
		if err != nil {
			t.Fatal(err)
		}
		messageIDs = append(messageIDs, event.Chat.ID)
	}
	update, err := service.Control(room.ID, "viewer", "Viewer", ControlInput{Action: ActionSeek, CurrentTime: 123})
	if err != nil {
		t.Fatal(err)
	}

	var latest Event
	for {
		select {
		case latest = <-events:
		default:
			if latest.Hub.StateVersion != update.Hub.StateVersion || latest.Hub.CurrentTime != 123 {
				t.Fatalf("slow subscriber missed final canonical state: %+v", latest.Hub)
			}
			if len(latest.Hub.Messages) != len(messageIDs) {
				t.Fatalf("chat recovery has %d messages, want %d", len(latest.Hub.Messages), len(messageIDs))
			}
			for i, id := range messageIDs {
				if latest.Hub.Messages[i].ID != id {
					t.Fatalf("chat recovery reordered message %d", i)
				}
			}
			if err := service.Readiness(room.ID, "viewer", ReadinessInput{
				ViewerID: latest.ViewerID, VideoPath: latest.Hub.VideoPath, MediaVersion: latest.Hub.MediaVersion,
				Status: ReadinessReady, BufferedAheadSec: 5,
			}); err != nil {
				t.Fatalf("evicted initial snapshot lost the live viewer identity: %v", err)
			}
			return
		}
	}
}

func TestMembershipTracksUsersAcrossTabs(t *testing.T) {
	t.Parallel()

	service := NewService()
	room, err := service.CreateHub("owner", "Owner", "movie.mp4", 0, false)
	if err != nil {
		t.Fatal(err)
	}
	observer, observerDone, err := service.Subscribe(room.ID, "owner", "Owner")
	if err != nil {
		t.Fatal(err)
	}
	defer observerDone()
	nextEvent := func() Event {
		t.Helper()
		select {
		case event := <-observer:
			return event
		default:
			t.Fatal("missing presence event")
			return Event{}
		}
	}
	nextEvent() // Initial snapshot.
	nextEvent() // Owner joined.

	_, firstDone, err := service.Subscribe(room.ID, "viewer", "Viewer")
	if err != nil {
		t.Fatal(err)
	}
	defer firstDone()
	join := nextEvent()
	if join.Action != "join" || len(join.Hub.Members) != 2 {
		t.Fatalf("first tab join = %+v", join)
	}
	_, secondDone, err := service.Subscribe(room.ID, "viewer", "Viewer")
	if err != nil {
		t.Fatal(err)
	}
	defer secondDone()
	select {
	case event := <-observer:
		t.Fatalf("second tab emitted duplicate presence: %+v", event)
	default:
	}

	firstDone()
	firstDone() // Cleanup must be idempotent.
	select {
	case event := <-observer:
		t.Fatalf("closing one tab emitted a false leave: %+v", event)
	default:
	}
	current, err := service.GetHub(room.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(current.Members) != 2 {
		t.Fatalf("active second tab disappeared: %+v", current.Members)
	}

	secondDone()
	leave := nextEvent()
	if leave.Action != "leave" || len(leave.Hub.Members) != 1 || leave.Hub.Members[0].ID != "owner" {
		t.Fatalf("last tab leave = %+v", leave)
	}
}

func TestSourcePreparationAndReplayRespectPlaybackIntent(t *testing.T) {
	t.Parallel()
	service, room, now := readinessRoom(t)
	viewer := subscribeReadinessViewer(t, service, room.ID, "owner")
	viewer.report(t, service, room, ReadinessReady, 8)
	video, err := service.Control(room.ID, "owner", "Owner", ControlInput{
		Action: ActionVideo, VideoPath: "next.mp4",
	})
	if err != nil || video.Hub.MediaVersion <= room.MediaVersion {
		t.Fatalf("source change did not invalidate preparation: %+v, %v", video, err)
	}
	viewer.report(t, service, room, ReadinessReady, 8)
	preparing, _ := service.GetHub(room.ID)
	if preparing.Status != StatusPaused || preparing.Members[0].Status != ReadinessLoading {
		t.Fatalf("old source report prepared or started the new source: %+v", preparing)
	}
	viewer.report(t, service, *video.Hub, ReadinessReady, 8)
	prepared, _ := service.GetHub(room.ID)
	if prepared.Status != StatusPaused {
		t.Fatalf("source preparation started paused playback: %+v", prepared)
	}
	if _, err := service.Control(room.ID, "owner", "Owner", ControlInput{Action: ActionPlay}); err != nil {
		t.Fatal(err)
	}
	*now = now.Add(10 * time.Second)
	ended, err := service.Control(room.ID, "owner", "Owner", ControlInput{Action: ActionEnded, CurrentTime: 10})
	if err != nil {
		t.Fatal(err)
	}
	viewer.report(t, service, *ended.Hub, ReadinessReady, 8)
	stillEnded, _ := service.GetHub(room.ID)
	if stillEnded.Status != StatusEnded || stillEnded.StateVersion != ended.Hub.StateVersion {
		t.Fatalf("late readiness restarted ended playback: %+v", stillEnded)
	}
	replay, err := service.Control(room.ID, "owner", "Owner", ControlInput{Action: ActionPlay})
	if err != nil || replay.Hub.Status != StatusBuffering || replay.Hub.BasePositionSec != 0 ||
		replay.Hub.MediaVersion <= ended.Hub.MediaVersion {
		t.Fatalf("replay reused end-of-media preparation: %+v, %v", replay, err)
	}
	viewer.report(t, service, *ended.Hub, ReadinessReady, 8)
	waiting, _ := service.GetHub(room.ID)
	if waiting.Status != StatusBuffering {
		t.Fatalf("old ready report released replay: %+v", waiting)
	}
	viewer.report(t, service, *replay.Hub, ReadinessReady, 8)
	restarted, _ := service.GetHub(room.ID)
	if restarted.Status != StatusPlaying || restarted.CurrentTime != 0 {
		t.Fatalf("fresh replay preparation did not start at zero: %+v", restarted)
	}
}

func TestReadinessFreezesAndRejectsOldSeekGeneration(t *testing.T) {
	t.Parallel()
	service, room, now := readinessRoom(t)
	first := subscribeReadinessViewer(t, service, room.ID, "owner")
	second := subscribeReadinessViewer(t, service, room.ID, "viewer")
	first.report(t, service, room, ReadinessReady, 8)
	second.report(t, service, room, ReadinessReady, 8)
	play, err := service.Control(room.ID, "owner", "Owner", ControlInput{Action: ActionPlay})
	if err != nil || play.Hub.Status != StatusPlaying {
		t.Fatalf("ready room did not play: %+v, %v", play, err)
	}
	*now = now.Add(5 * time.Second)
	first.report(t, service, *play.Hub, ReadinessBuffering, 0)
	waiting, _ := service.GetHub(room.ID)
	if waiting.Status != StatusBuffering || waiting.BasePositionSec != 17 ||
		waiting.MediaVersion <= play.Hub.MediaVersion ||
		materializePosition(waiting.Playback, now.Add(time.Hour).UnixMilli()) != 17 {
		t.Fatalf("starvation did not freeze a new common target: %+v", waiting)
	}
	second.report(t, service, *play.Hub, ReadinessReady, 8)
	stillWaiting, _ := service.GetHub(room.ID)
	if stillWaiting.StateVersion != waiting.StateVersion || stillWaiting.Status != StatusBuffering {
		t.Fatalf("old ready report advanced the waiting room: %+v", stillWaiting)
	}
	first.report(t, service, waiting, ReadinessReady, 8)
	second.report(t, service, waiting, ReadinessReady, 8)
	resumed, _ := service.GetHub(room.ID)
	if resumed.Status != StatusPlaying || resumed.BasePositionSec != 17 ||
		resumed.MediaVersion != waiting.MediaVersion {
		t.Fatalf("recovery changed the prepared target or generation: %+v", resumed)
	}
	seek, err := service.Control(room.ID, "viewer", "Viewer", ControlInput{Action: ActionSeek, CurrentTime: 80})
	if err != nil || seek.Hub.Status != StatusBuffering || seek.Hub.BasePositionSec != 80 ||
		seek.Hub.MediaVersion <= resumed.MediaVersion {
		t.Fatalf("seek did not invalidate preparation: %+v, %v", seek, err)
	}
	first.report(t, service, resumed, ReadinessReady, 8)
	second.report(t, service, *seek.Hub, ReadinessReady, 8)
	stillWaiting, _ = service.GetHub(room.ID)
	if stillWaiting.Status != StatusBuffering || stillWaiting.StateVersion != seek.Hub.StateVersion {
		t.Fatalf("a late same-video report released a seek: %+v", stillWaiting)
	}
	first.report(t, service, *seek.Hub, ReadinessReady, 8)
	resumed, _ = service.GetHub(room.ID)
	if resumed.Status != StatusPlaying || resumed.BasePositionSec != 80 {
		t.Fatalf("fresh seek preparation did not resume: %+v", resumed)
	}
}

func TestManualPauseWinsOverReadinessAndPolicy(t *testing.T) {
	t.Parallel()
	service, room, _ := readinessRoom(t)
	viewer := subscribeReadinessViewer(t, service, room.ID, "owner")
	play, err := service.Control(room.ID, "owner", "Owner", ControlInput{Action: ActionPlay})
	if err != nil || play.Hub.Status != StatusBuffering || play.Hub.MediaVersion != room.MediaVersion {
		t.Fatalf("unprepared play did not wait at its existing fixed target: %+v, %v", play, err)
	}
	disabled := false
	unblocked, err := service.Control(room.ID, "owner", "Owner", ControlInput{
		Action: ActionSetWaitForEveryone, WaitForEveryone: &disabled,
	})
	if err != nil || unblocked.Hub.Status != StatusPlaying || unblocked.Hub.WaitForEveryone {
		t.Fatalf("owner could not disable automatic waiting: %+v, %v", unblocked, err)
	}
	enabled := true
	waiting, err := service.Control(room.ID, "owner", "Owner", ControlInput{
		Action: ActionSetWaitForEveryone, WaitForEveryone: &enabled,
	})
	if err != nil || waiting.Hub.Status != StatusBuffering {
		t.Fatalf("enabling waiting did not freeze the unprepared room: %+v, %v", waiting, err)
	}
	pause, err := service.Control(room.ID, "owner", "Owner", ControlInput{Action: ActionPause})
	if err != nil || pause.Hub.Status != StatusPaused {
		t.Fatalf("manual pause did not cancel pending play: %+v, %v", pause, err)
	}
	policy, err := service.Control(room.ID, "owner", "Owner", ControlInput{
		Action: ActionSetWaitForEveryone, WaitForEveryone: &disabled,
	})
	if err != nil {
		t.Fatal(err)
	}
	viewer.report(t, service, *policy.Hub, ReadinessReady, 10)
	paused, _ := service.GetHub(room.ID)
	if paused.Status != StatusPaused || paused.StateVersion != policy.Hub.StateVersion ||
		paused.MediaVersion != waiting.Hub.MediaVersion || paused.CurrentTime != pause.Hub.CurrentTime {
		t.Fatalf("policy/readiness overrode manual pause: %+v", paused)
	}
}

func TestReadinessExpiryIgnoresStaleReports(t *testing.T) {
	t.Parallel()
	service, room, now := readinessRoom(t)
	active := subscribeReadinessViewer(t, service, room.ID, "owner")
	lost := subscribeReadinessViewer(t, service, room.ID, "viewer")
	if _, err := service.Control(room.ID, "owner", "Owner", ControlInput{Action: ActionPlay}); err != nil {
		t.Fatal(err)
	}
	seek, err := service.Control(room.ID, "owner", "Owner", ControlInput{Action: ActionSeek, CurrentTime: 50})
	if err != nil {
		t.Fatal(err)
	}
	*now = now.Add(19 * time.Second)
	active.report(t, service, *seek.Hub, ReadinessReady, 8)
	lost.report(t, service, room, ReadinessReady, 8) // Must not renew an obsolete preparation.
	service.SweepReadiness(room.ID)
	waiting, _ := service.GetHub(room.ID)
	if waiting.Status != StatusBuffering {
		t.Fatalf("lease expired before its boundary: %+v", waiting)
	}
	*now = now.Add(time.Second)
	service.SweepReadiness(room.ID)
	resumed, _ := service.GetHub(room.ID)
	if resumed.Status != StatusPlaying || resumed.BasePositionSec != 50 ||
		resumed.Members[1].Status != ReadinessAway {
		t.Fatalf("silent obsolete reporter held the room past expiry: %+v", resumed)
	}
	version := resumed.StateVersion
	service.SweepReadiness(room.ID)
	unchanged, _ := service.GetHub(room.ID)
	if unchanged.StateVersion != version {
		t.Fatalf("repeated expiry sweep changed playback: %+v", unchanged)
	}
	lost.report(t, service, resumed, ReadinessBuffering, 0)
	rejoined, _ := service.GetHub(room.ID)
	if rejoined.Status != StatusBuffering || rejoined.MediaVersion <= resumed.MediaVersion {
		t.Fatalf("a fresh recovered tab was not included in waiting: %+v", rejoined)
	}
}

func TestSameUserTabsHaveIndependentReadiness(t *testing.T) {
	t.Parallel()
	service, room, _ := readinessRoom(t)
	first := subscribeReadinessViewer(t, service, room.ID, "owner")
	second := subscribeReadinessViewer(t, service, room.ID, "owner")
	if first.id == second.id {
		t.Fatal("independent subscriptions share an identity")
	}
	first.report(t, service, room, ReadinessReady, 9)
	play, err := service.Control(room.ID, "owner", "Owner", ControlInput{Action: ActionPlay})
	if err != nil || play.Hub.Status != StatusBuffering || len(play.Hub.Members) != 1 {
		t.Fatalf("one ready tab hid the other loading tab: %+v, %v", play, err)
	}
	second.report(t, service, *play.Hub, ReadinessBlocked, 0)
	first.report(t, service, *play.Hub, ReadinessReady, 9)
	blocked, _ := service.GetHub(room.ID)
	if blocked.Status != StatusBuffering || blocked.Members[0].Status != ReadinessBlocked ||
		blocked.Members[0].BufferedAheadSec != 0 {
		t.Fatalf("same-user reports overwrote a blocked tab: %+v", blocked)
	}
	second.done()
	second.done()
	resumed, _ := service.GetHub(room.ID)
	if resumed.Status != StatusPlaying || len(resumed.Members) != 1 ||
		resumed.Members[0].Status != ReadinessReady || resumed.Members[0].BufferedAheadSec != 9 {
		t.Fatalf("disconnect did not release only the blocked tab: %+v", resumed)
	}
	err = service.Readiness(room.ID, "owner", ReadinessInput{
		ViewerID: second.id, VideoPath: room.VideoPath, MediaVersion: resumed.MediaVersion, Status: ReadinessReady,
	})
	if err != ErrForbidden {
		t.Fatalf("closed subscription report returned %v, want forbidden", err)
	}
}

func TestExpiredTabDoesNotHideFreshSameUserReadiness(t *testing.T) {
	t.Parallel()
	service, room, now := readinessRoom(t)
	active := subscribeReadinessViewer(t, service, room.ID, "owner")
	_ = subscribeReadinessViewer(t, service, room.ID, "owner")
	if _, err := service.Control(room.ID, "owner", "Owner", ControlInput{Action: ActionPlay}); err != nil {
		t.Fatal(err)
	}
	*now = now.Add(19 * time.Second)
	active.report(t, service, room, ReadinessReady, 7)
	*now = now.Add(time.Second)
	service.SweepReadiness(room.ID)
	current, _ := service.GetHub(room.ID)
	if current.Status != StatusPlaying || len(current.Members) != 1 ||
		current.Members[0].Status != ReadinessReady || current.Members[0].BufferedAheadSec != 7 {
		t.Fatalf("expired same-user tab polluted fresh readiness: %+v", current)
	}
}

func TestLeanReadinessOverflowRecoversPlaybackAndChat(t *testing.T) {
	t.Parallel()
	service, room, _ := readinessRoom(t)
	viewer := subscribeReadinessViewer(t, service, room.ID, "owner")
	drainWatchEvents(viewer.events)
	viewer.report(t, service, room, ReadinessReady, 3)
	lean := <-viewer.events
	if lean.Type != "readiness" || lean.Hub != nil || lean.HubID != room.ID ||
		lean.PresenceVersion <= room.PresenceVersion || len(lean.Members) != 1 || lean.ViewerID != "" {
		t.Fatalf("readiness was not a versioned lean update: %+v", lean)
	}
	payload, err := json.Marshal(lean)
	if err != nil {
		t.Fatal(err)
	}
	var wire map[string]json.RawMessage
	if err := json.Unmarshal(payload, &wire); err != nil {
		t.Fatal(err)
	}
	if _, exists := wire["hub"]; exists {
		t.Fatalf("readiness included full room/chat history: %s", payload)
	}
	viewer.report(t, service, room, ReadinessReady, 3)
	if events := drainWatchEvents(viewer.events); len(events) != 0 {
		t.Fatalf("unchanged readiness produced updates: %+v", events)
	}
	other := subscribeReadinessViewer(t, service, room.ID, "viewer")
	for _, event := range drainWatchEvents(viewer.events) {
		if event.ViewerID != "" {
			t.Fatalf("a broadcast disclosed a subscription identity: %+v", event)
		}
	}
	drainWatchEvents(other.events)
	message, err := service.Chat(room.ID, "owner", "Owner", "retain this message")
	if err != nil {
		t.Fatal(err)
	}
	seek, err := service.Control(room.ID, "owner", "Owner", ControlInput{Action: ActionSeek, CurrentTime: 45})
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 40; i++ {
		viewer.report(t, service, *seek.Hub, ReadinessReady, float64(i))
	}
	events := drainWatchEvents(viewer.events)
	latest := events[len(events)-1]
	if latest.Hub == nil || latest.Hub.CurrentTime != 45 || latest.Hub.StateVersion != seek.Hub.StateVersion ||
		latest.Hub.PresenceVersion <= lean.PresenceVersion || latest.Hub.Members[0].BufferedAheadSec != 39 ||
		len(latest.Hub.Messages) != 1 || latest.Hub.Messages[0].ID != message.Chat.ID ||
		latest.ViewerID != viewer.id {
		t.Fatalf("lean overflow lost room/chat state or subscription identity: %+v", latest)
	}
	otherEvents := drainWatchEvents(other.events)
	otherLatest := otherEvents[len(otherEvents)-1]
	if otherLatest.Hub == nil || otherLatest.ViewerID != other.id || otherLatest.ViewerID == latest.ViewerID ||
		otherLatest.Hub.PresenceVersion != latest.Hub.PresenceVersion {
		t.Fatalf("overflow did not recover the second subscription independently: %+v", otherLatest)
	}
}

func readinessRoom(t *testing.T) (*Service, Snapshot, *time.Time) {
	t.Helper()
	now := time.Unix(1_000, 0)
	service := NewService()
	service.now = func() time.Time { return now }
	room, err := service.CreateHub("owner", "Owner", "movie.mp4", 12, false)
	if err != nil {
		t.Fatal(err)
	}
	return service, room, &now
}

type readinessViewer struct {
	id     string
	userID string
	events <-chan Event
	done   func()
}

func subscribeReadinessViewer(t *testing.T, service *Service, hubID, userID string) readinessViewer {
	t.Helper()
	events, done, err := service.Subscribe(hubID, userID, userID)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(done)
	initial := <-events
	if initial.Type != "room_state" || initial.Hub == nil || initial.ViewerID == "" {
		t.Fatalf("missing subscription identity and initial state: %+v", initial)
	}
	return readinessViewer{id: initial.ViewerID, userID: userID, events: events, done: done}
}

func (viewer readinessViewer) report(t *testing.T, service *Service, room Snapshot, status string, buffer float64) {
	t.Helper()
	if err := service.Readiness(room.ID, viewer.userID, ReadinessInput{
		ViewerID: viewer.id, VideoPath: room.VideoPath, MediaVersion: room.MediaVersion,
		Status: status, BufferedAheadSec: buffer, LatencyMs: 25,
	}); err != nil {
		t.Fatal(err)
	}
}

func drainWatchEvents(events <-chan Event) []Event {
	var drained []Event
	for {
		select {
		case event, open := <-events:
			if !open {
				return drained
			}
			drained = append(drained, event)
		default:
			return drained
		}
	}
}
