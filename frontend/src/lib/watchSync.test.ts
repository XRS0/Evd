import { test } from "node:test";
import assert from "node:assert/strict";
import { bufferedAhead, PlaybackSync, roomTime, sampleWatchClock, type WatchClock } from "./watchSync";

const playing = { status: "playing", playbackRate: 1, basePositionSec: 10, currentTime: 22, serverTimestampMs: 2000 } as const;

function player(time: number, bufferEnd = 120) {
  return {
    duration: 120, currentTime: time, readyState: 4, paused: false, seeking: false, playbackRate: 1,
    preservesPitch: true, pause() { this.paused = true; },
    buffered: { length: 1, start: () => 0, end: () => bufferEnd },
  };
}

test("buffered ahead uses one TimeRanges snapshot per measurement with disjoint ranges", () => {
  let reads = 0;
  const video = {
    currentTime: 11,
    get buffered() {
      reads++;
      return { length: 2, start: (i: number) => [0, 10][i], end: (i: number) => [5, 15][i] };
    },
  };
  assert.equal(bufferedAhead(video), 4);
  assert.equal(reads, 1);
  assert.equal(bufferedAhead(video, 8), 0);
  assert.equal(reads, 2);
});

test("room time uses the fresh snapshot while recalibrating, pauses stay fixed", () => {
  const state = { ...playing, playbackRate: 1.5 };
  assert.equal(roomTime(state, 3000, 1000, null), 25);
  assert.equal(roomTime(state, 3000, 1000, 1000), 13);
  assert.equal(roomTime({ ...state, status: "paused" }, 3000, 1000, 1000), 10);
  assert.equal(roomTime(state, 3000, 1000, -2000), 10);
});

test("clock ignores late and invalid pings and forgets old samples", () => {
  const clock: WatchClock = { samples: [], offset: null, latencyMs: 0 };
  sampleWatchClock(clock, 100, 120, 1110);
  sampleWatchClock(clock, 200, 300, 1800);
  sampleWatchClock(clock, 0, 6000, 3500);
  sampleWatchClock(clock, 400, 401, NaN);
  assert.equal(clock.offset, 1000);
  assert.equal(clock.latencyMs, 100);
  sampleWatchClock(clock, 130000, 130030, 132015);
  assert.equal(clock.offset, 2000);
});

test("a reconnect or a track change aligns once even beyond the buffered range", () => {
  const sync = new PlaybackSync(), video = player(2, 5);
  sync.realign();
  assert.equal(sync.apply(video, playing, 24, 2000, false), false);
  assert.equal(video.currentTime, 24);
  video.seeking = true;
  assert.equal(sync.apply(video, playing, 36, 14000, false), false);
  assert.equal(video.currentTime, 24);
  video.seeking = false;
  assert.equal(sync.apply(video, playing, 36, 14100, false), true);
  assert.equal(sync.aligning, false);
  assert.equal(video.currentTime, 24);
});

test("a decoder missing the paused target gets a bounded retry, never a moving target", () => {
  const sync = new PlaybackSync(), video = player(5);
  const state = { ...playing, status: "paused" as const };
  sync.realign();
  sync.apply(video, state, 10, 0, true);
  video.currentTime = 9.5;
  sync.apply(video, state, 10, 500, true);
  assert.equal(video.currentTime, 9.5);
  sync.apply(video, state, 10, 1500, true);
  assert.equal(video.currentTime, 10);
  assert.equal(sync.apply(video, state, 10, 2000, true), false);
  assert.equal(sync.aligning, false);
  assert.equal(video.paused, true);
});

test("a rejected play restores the paused position without a new room version", () => {
  const sync = new PlaybackSync(), video = player(10);
  const paused = { ...playing, status: "paused" as const };
  sync.apply(video, paused, 10, 0, true);
  video.paused = false;
  video.currentTime = 10.8;
  assert.equal(sync.apply(video, paused, 10, 800, false), false);
  assert.equal(video.paused, true);
  assert.equal(video.currentTime, 10);
  assert.equal(sync.aligning, true);
  sync.apply(video, paused, 10, 900, true);
  assert.equal(sync.aligning, false);
  assert.equal(sync.failed, false);
});

test("small offsets at a fixed target stay within the readiness tolerance", () => {
  for (const status of ["paused", "buffering", "ended"] as const) {
    const sync = new PlaybackSync(), video = player(9.7);
    sync.apply(video, { ...playing, status }, 10, 0, true);
    assert.equal(video.currentTime, 9.7);
    assert.equal(sync.aligning, false);
  }
});

test("automatic correction of a frozen target stops after two missed seeks", () => {
  const sync = new PlaybackSync(), video = player(11);
  const state = { ...playing, status: "buffering" as const };
  for (const time of [0, 1100, 2200, 3300, 4400]) {
    video.currentTime = 11;
    sync.apply(video, state, 10, time, false);
    assert.equal(video.currentTime, time < 2200 ? 10 : 11);
  }
  assert.equal(sync.failed, true);
  assert.equal(sync.aligning, false);
});

test("synchronizing a paused player does not repeat DOM pause calls", () => {
  const sync = new PlaybackSync(), video = player(10);
  let pauses = 0;
  video.pause = () => { video.paused = true; pauses++; };
  for (const time of [0, 500, 1000, 1500]) {
    sync.apply(video, { ...playing, status: "paused" }, 10, time, true);
  }
  assert.equal(pauses, 1);
});

test("large unbuffered drift triggers a single range jump and does not keep chasing a slow link", () => {
  const sync = new PlaybackSync(), video = player(0, 5);
  sync.apply(video, playing, 20, 0, true);
  assert.equal(video.currentTime, 20);
  sync.apply(video, playing, 32, 12000, true);
  assert.equal(video.currentTime, 20);
  assert.equal(video.playbackRate, 1.05);
  sync.apply(video, playing, 20, 12100, true);
  assert.equal(video.playbackRate, 1);
  sync.apply(video, playing, 38, 25000, true);
  assert.equal(video.currentTime, 38);
});

test("soft correction respects shared speed, corrects both directions and returns to normal", () => {
  const sync = new PlaybackSync(), video = player(10);
  const state = { ...playing, playbackRate: 1.5 };
  sync.apply(video, state, 11, 0, true);
  assert.ok(video.playbackRate > 1.5 && video.playbackRate <= 1.5 * 1.05);
  sync.apply(video, state, 9.5, 500, true);
  assert.ok(video.playbackRate < 1.5 && video.playbackRate >= 1.5 * 0.95);
  sync.apply(video, state, 10.04, 1000, true);
  assert.equal(video.playbackRate, 1.5);
  assert.equal(video.currentTime, 10);
});

test("never seek on small playback jitter or while a decoder has no data", () => {
  const sync = new PlaybackSync(), video = player(10);
  video.readyState = 1;
  sync.apply(video, playing, 90, 0, true);
  assert.equal(video.currentTime, 10);
  video.readyState = 4;
  sync.apply(video, playing, 12, 1000, true);
  assert.equal(video.currentTime, 12);
  sync.apply(video, playing, 14, 1500, true);
  assert.equal(video.currentTime, 12);
});

test("persistent decoder misses expose retry rather than getting stuck loading", () => {
  const sync = new PlaybackSync(), video = player(0);
  sync.realign();
  for (const time of [0, 1100, 2200]) {
    video.currentTime = 9;
    sync.apply(video, { ...playing, status: "paused" }, 10, time, true);
  }
  assert.equal(sync.failed, true);
  assert.equal(sync.aligning, false);
  sync.realign();
  assert.equal(sync.failed, false);
});
