import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createForegroundPoller, hasNewlyCompletedTorrent, torrentRefreshInterval } from "./foregroundPolling";
import { torrentSnapshot } from "./listSnapshots";

function createClock() {
  let now = 0;
  let nextId = 0;
  const timers = new Map<number, { at: number; callback: () => void }>();
  return {
    timers: {
      setTimeout(callback: () => void, milliseconds: number) {
        const id = ++nextId;
        timers.set(id, { at: now + milliseconds, callback });
        return id;
      },
      clearTimeout(id: number) { timers.delete(id); },
    },
    pending: () => timers.size,
    async advance(milliseconds: number) {
      const target = now + milliseconds;
      await setImmediate();
      while (true) {
        let next: { id: number; at: number; callback: () => void } | undefined;
        for (const [id, timer] of timers) {
          if (timer.at <= target && (!next || timer.at < next.at)) next = { id, ...timer };
        }
        if (!next) break;
        now = next.at;
        timers.delete(next.id);
        next.callback();
        await setImmediate();
      }
      now = target;
      await setImmediate();
    },
  };
}

type Deferred = { promise: Promise<void>; resolve: () => void; reject: (error: Error) => void };

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

test("independent library and torrent schedules adapt after active work becomes seeding-only", async () => {
  const clock = createClock();
  let libraryReads = 0;
  let torrentReads = 0;
  let snapshot = [{ status: "downloading", percentDone: 0.5, isFinished: false }];
  const library = createForegroundPoller({
    timers: clock.timers,
    isCurrent: () => true,
    isForeground: () => true,
    interval: () => 30_000,
    request: async () => { libraryReads++; },
  });
  const torrents = createForegroundPoller({
    timers: clock.timers,
    isCurrent: () => true,
    isForeground: () => true,
    interval: () => torrentRefreshInterval(snapshot),
    request: async () => {
      torrentReads++;
      if (torrentReads === 2) snapshot = [{ status: "seeding", percentDone: 1, isFinished: true }];
    },
  });
  library.start();
  torrents.start();
  await clock.advance(3499);
  assert.deepEqual([libraryReads, torrentReads], [1, 1]);
  await clock.advance(1);
  assert.deepEqual([libraryReads, torrentReads], [1, 2]);
  await clock.advance(14_999);
  assert.equal(torrentReads, 2);
  await clock.advance(1);
  assert.equal(torrentReads, 3);
  await clock.advance(11_500);
  assert.deepEqual([libraryReads, torrentReads], [2, 3]);
  library.stop();
  torrents.stop();
  assert.equal(clock.pending(), 0);
});

test("queued incomplete work and checking stay responsive while stopped or completed queues stay idle", async () => {
  for (const item of [
    { status: "check_wait", percentDone: 0.2, isFinished: false, responsive: true },
    { status: "checking", percentDone: 1, isFinished: true, responsive: true },
    { status: "download_wait", percentDone: 0.2, isFinished: false, responsive: true },
    { status: "download_wait", percentDone: 1, isFinished: true, responsive: false },
    { status: "downloading", percentDone: 1, isFinished: false, responsive: false },
    { status: "downloading", percentDone: 0.8, isFinished: true, responsive: false },
    { status: "stopped", percentDone: 0.2, isFinished: false, responsive: false },
    { status: "seed_wait", percentDone: 1, isFinished: true, responsive: false },
  ]) {
    const clock = createClock();
    let reads = 0;
    const poller = createForegroundPoller({
      timers: clock.timers,
      isCurrent: () => true,
      isForeground: () => true,
      interval: () => torrentRefreshInterval([item]),
      request: async () => { reads++; },
    });
    poller.start();
    await clock.advance(3500);
    assert.equal(reads, item.responsive ? 2 : 1, item.status);
    poller.stop();
  }
});

test("hidden and offline transitions cancel periodic reads and each foreground return refreshes promptly", async () => {
  const clock = createClock();
  let visible = true;
  let online = true;
  let reads = 0;
  const poller = createForegroundPoller({
    timers: clock.timers,
    isCurrent: () => true,
    isForeground: () => visible && online,
    interval: () => 3500,
    request: async () => { reads++; },
  });
  poller.start();
  await clock.advance(0);
  visible = false;
  poller.foregroundChanged();
  await clock.advance(60_000);
  assert.equal(reads, 1);
  assert.equal(clock.pending(), 0);
  online = false;
  visible = true;
  poller.foregroundChanged();
  await clock.advance(60_000);
  assert.equal(reads, 1);
  online = true;
  poller.foregroundChanged();
  await clock.advance(0);
  assert.equal(reads, 2);
  visible = false;
  poller.foregroundChanged();
  visible = true;
  poller.foregroundChanged();
  await clock.advance(0);
  assert.equal(reads, 3);
  poller.stop();
});

test("focus and online bursts join an in-flight request without a second read or overlap", async () => {
  const clock = createClock();
  const pending = deferred();
  let reads = 0;
  const poller = createForegroundPoller({
    timers: clock.timers,
    isCurrent: () => true,
    isForeground: () => true,
    interval: () => 3500,
    request: async () => { reads++; await pending.promise; },
  });
  poller.start();
  await clock.advance(0);
  for (let index = 0; index < 4; index++) poller.foregroundChanged();
  await clock.advance(20_000);
  assert.equal(reads, 1);
  assert.equal(clock.pending(), 0);
  pending.resolve();
  await clock.advance(3499);
  assert.equal(reads, 1);
  await clock.advance(1);
  assert.equal(reads, 2);
  poller.stop();
});

test("manual mutation refreshes queue one fresh read after an older snapshot and run even while hidden", async () => {
  const clock = createClock();
  const pending = deferred();
  let reads = 0;
  let visible = true;
  const poller = createForegroundPoller({
    timers: clock.timers,
    isCurrent: () => true,
    isForeground: () => visible,
    interval: () => 30_000,
    request: async () => { if (++reads === 1) await pending.promise; },
  });
  poller.start();
  await clock.advance(0);
  visible = false;
  poller.foregroundChanged();
  const firstRefresh = poller.refresh();
  const secondRefresh = poller.refresh();
  assert.equal(firstRefresh, secondRefresh);
  await clock.advance(30_000);
  assert.equal(reads, 1);
  pending.resolve();
  await firstRefresh;
  assert.equal(reads, 2);
  assert.equal(clock.pending(), 0);
  await poller.refresh();
  assert.equal(reads, 3);
  await clock.advance(60_000);
  assert.equal(reads, 3);
  poller.stop();
});

test("initial background load remains immediate but cannot start periodic reads", async () => {
  const clock = createClock();
  let reads = 0;
  const poller = createForegroundPoller({
    timers: clock.timers,
    isCurrent: () => true,
    isForeground: () => false,
    interval: () => 3500,
    request: async () => { reads++; },
  });
  poller.start();
  await clock.advance(60_000);
  assert.equal(reads, 1);
  assert.equal(clock.pending(), 0);
  poller.stop();
});

test("only a known incomplete torrent becoming complete refreshes the library", () => {
  const incomplete = { id: 1, status: "downloading", percentDone: 0.4, isFinished: false };
  const complete = { ...incomplete, status: "seeding", percentDone: 1 };
  const finishedSelection = { ...incomplete, status: "stopped", isFinished: true };
  assert.equal(hasNewlyCompletedTorrent([], [complete]), false);
  assert.equal(hasNewlyCompletedTorrent([incomplete], [{ ...incomplete, percentDone: 0.9 }]), false);
  assert.equal(hasNewlyCompletedTorrent([incomplete], [complete]), true);
  assert.equal(hasNewlyCompletedTorrent([incomplete], [finishedSelection]), true);
  assert.equal(hasNewlyCompletedTorrent([complete], [complete]), false);
  assert.equal(hasNewlyCompletedTorrent([incomplete], [{ ...complete, id: 2 }]), false);
  assert.equal(hasNewlyCompletedTorrent([incomplete], []), false);
});

test("rounded torrent and file percentages keep polling until the last byte, then refresh once", () => {
  const file = { index: 3, path: "episode.mp4", size: 1000, wanted: true };
  const torrent = { id: 8, status: "downloading" };
  const partial = torrentSnapshot([{ ...torrent, percentDone: 0.99, files: [{ ...file, bytesCompleted: 990 }] }]);
  const rounded = torrentSnapshot([{ ...torrent, percentDone: 1, files: [{ ...file, bytesCompleted: 995, progress: 100 }] }], partial);
  const complete = torrentSnapshot([{ ...torrent, percentDone: 1, files: [{ ...file, bytesCompleted: 1000, progress: 100 }] }], rounded);
  const seeding = torrentSnapshot([{ ...complete[0], status: "seeding", isFinished: true }], complete);
  assert.equal(torrentRefreshInterval(rounded), 3500);
  assert.equal(hasNewlyCompletedTorrent(partial, rounded), false);
  assert.equal(hasNewlyCompletedTorrent(rounded, complete), true);
  assert.equal(torrentRefreshInterval(complete), 15_000);
  assert.equal(hasNewlyCompletedTorrent(complete, seeding), false);
  assert.equal(torrentRefreshInterval(seeding), 15_000);
});

test("completing an episode refreshes the library even when another episode is selected", () => {
  const first = { index: 2, path: "one.mp4", size: 100, bytesCompleted: 97, wanted: true };
  const second = { index: 5, path: "two.mp4", size: 100, bytesCompleted: 12, wanted: false };
  const torrent = { id: 9, status: "downloading", percentDone: 0.5 };
  const initial = torrentSnapshot([{ ...torrent, files: [first, second] }]);
  const switched = torrentSnapshot([{ ...torrent, files: [{ ...second, wanted: true }, { ...first, wanted: false }] }], initial);
  const completed = torrentSnapshot([{ ...torrent, files: [{ ...second, wanted: true }, { ...first, wanted: false, bytesCompleted: 100 }] }], initial);
  assert.equal(hasNewlyCompletedTorrent(initial, switched), false);
  assert.equal(hasNewlyCompletedTorrent(initial, completed), true);
  assert.equal(torrentRefreshInterval(completed), 3500);
  assert.equal(hasNewlyCompletedTorrent(completed, structuredClone(completed)), false);
  assert.equal(hasNewlyCompletedTorrent(initial, [{ ...completed[0], id: 10 }]), false);
});

test("selection, pause and checking determine polling even with stale aggregate progress", () => {
  const torrent = { status: "downloading", percentDone: 0.1 };
  const file = { size: 100, bytesCompleted: 40, wanted: true };
  const selected = torrentSnapshot([{ ...torrent, files: [file] }]);
  const waiting = torrentSnapshot([{ ...torrent, files: [{ ...file, wanted: false }] }]);
  const finished = torrentSnapshot([{ ...torrent, files: [{ ...file, bytesCompleted: 100 }, { ...file, index: 1, wanted: false }] }]);
  assert.equal(torrentRefreshInterval(selected), 3500);
  assert.equal(torrentRefreshInterval([{ ...selected[0], status: "paused" }]), 15_000);
  assert.equal(torrentRefreshInterval(waiting), 15_000);
  assert.equal(torrentRefreshInterval(finished), 15_000);
  assert.equal(torrentRefreshInterval([{ ...finished[0], status: "checking" }]), 3500);
  assert.equal(hasNewlyCompletedTorrent(selected, [{ ...waiting[0], percentDone: 1, isFinished: true }]), false);
});

test("failed reads retain the next schedule and do not lose a queued explicit retry", async () => {
  const clock = createClock();
  const first = deferred();
  let reads = 0;
  const poller = createForegroundPoller({
    timers: clock.timers,
    isCurrent: () => true,
    isForeground: () => true,
    interval: () => 3500,
    request: async () => {
      reads++;
      if (reads === 1) await first.promise;
      else if (reads === 2) throw new Error("still offline");
    },
  });
  poller.start();
  await clock.advance(0);
  const retry = poller.refresh();
  first.reject(new Error("network failed"));
  await retry;
  assert.equal(reads, 2);
  await clock.advance(3500);
  assert.equal(reads, 3);
  poller.stop();
});

test("stop then restart ignores the previous request's late completion and timer", async () => {
  const clock = createClock();
  const first = deferred();
  const second = deferred();
  let reads = 0;
  const signals: AbortSignal[] = [];
  const poller = createForegroundPoller({
    timers: clock.timers,
    isCurrent: () => true,
    isForeground: () => true,
    interval: () => 3500,
    request: async signal => {
      signals.push(signal);
      if (++reads === 1) await first.promise;
      else if (reads === 2) await second.promise;
    },
  });
  poller.start();
  await clock.advance(0);
  poller.stop();
  poller.start();
  await clock.advance(0);
  assert.equal(reads, 2);
  assert.equal(signals[0].aborted, true);
  first.resolve();
  await clock.advance(10_000);
  assert.equal(reads, 2);
  assert.equal(clock.pending(), 0);
  second.resolve();
  await clock.advance(3500);
  assert.equal(reads, 3);
  poller.stop();
});

test("restored background jobs wait for visibility and stop immediately on terminal status", async () => {
  const clock = createClock();
  let visible = false;
  let reads = 0;
  const job = createForegroundPoller({
    timers: clock.timers,
    isCurrent: () => true,
    isForeground: () => visible,
    waitForForeground: true,
    interval: () => 1000,
    request: async () => {
      if (++reads === 2) job.stop();
    },
  });
  job.start();
  await clock.advance(60_000);
  assert.equal(reads, 0);
  visible = true;
  job.foregroundChanged();
  await clock.advance(0);
  assert.equal(reads, 1);
  visible = false;
  job.foregroundChanged();
  await clock.advance(60_000);
  assert.equal(reads, 1);
  visible = true;
  job.foregroundChanged();
  await clock.advance(60_000);
  assert.equal(reads, 2);
  assert.equal(clock.pending(), 0);
});

test("checking a large completed queue reads the previous IDs at most once per item", () => {
  let lookups = 0;
  const complete = { status: "seeding", percentDone: 1, isFinished: true };
  const previous = Array.from({ length: 1000 }, (_, id) => ({
    ...complete,
    get id() { lookups++; return id; },
  }));
  const next = Array.from({ length: 1000 }, (_, id) => ({ ...complete, id }));
  assert.equal(hasNewlyCompletedTorrent(previous, next), false);
  assert.ok(lookups <= previous.length);
});
