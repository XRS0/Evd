import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { MediaDetails } from "./media";
import { MediaDetailsCache, type MediaDetailsSnapshot } from "./mediaDetailsCache";

function details(path: string, duration = 100): MediaDetails {
  return { path, duration, width: 1920, height: 1080, videoCodec: "h264", audioTracks: [{ index: 0, language: "ru", title: "Russian", codec: "aac", channels: 2, isDefault: true }], subtitleTracks: [], thumbnailUrl: "/thumbnail" };
}

function fixture(inactiveLimit = 2) {
  let now = 0;
  let visible = true;
  let serial = 0;
  let activity: (() => void) | null = null;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const requests: { path: string; signal: AbortSignal; resolve: (response: Response) => void; reject: (error: Error) => void }[] = [];
  const cache = new MediaDetailsCache({
    inactiveLimit,
    now: () => now,
    isVisible: () => visible,
    watchActivity(callback) { activity = callback; return () => { activity = null; }; },
    schedule(callback, milliseconds) {
      const id = ++serial;
      timers.set(id, { at: now + milliseconds, callback });
      return () => { timers.delete(id); };
    },
    fetch: (input, init) => new Promise<Response>((resolve, reject) => {
      requests.push({ path: new URL(String(input), "https://example.test").searchParams.get("path")!, signal: init!.signal!, resolve, reject });
    }),
  });
  cache.setAccount("a");
  return {
    cache, requests, timers,
    consume(path: string, accountId = "a") {
      const seen: MediaDetailsSnapshot[] = [cache.getSnapshot(accountId, path)];
      const stop = cache.subscribe(accountId, path, () => { seen.push(cache.getSnapshot(accountId, path)); });
      return { seen, stop, snapshot: () => cache.getSnapshot(accountId, path) };
    },
    async respond(index: number, value: unknown, status = 200) {
      requests[index].resolve(new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } }));
      await setImmediate();
    },
    async advance(milliseconds: number) {
      const until = now + milliseconds;
      while (true) {
        const next = [...timers].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        now = next[1].at;
        timers.delete(next[0]);
        next[1].callback();
        await setImmediate();
      }
      now = until;
      await setImmediate();
    },
    activity() { activity?.(); },
    setVisible(value: boolean) { visible = value; activity?.(); },
  };
}

test("duplicate consumers share a request, and warm mounts synchronously retain fresh metadata", async () => {
  const f = fixture();
  const first = f.consume("film.mkv");
  const second = f.consume("film.mkv");
  assert.equal(f.requests.length, 1);
  first.stop();
  assert.equal(f.requests[0].signal.aborted, false);
  await f.respond(0, details("film.mkv"));
  const warmSnapshot = second.snapshot();
  assert.equal(warmSnapshot.details?.duration, 100);
  const third = f.consume("film.mkv");
  assert.strictEqual(third.seen[0], warmSnapshot);
  assert.equal(third.snapshot().loading, false);
  assert.equal(f.requests.length, 1);
  assert.strictEqual(third.snapshot(), third.snapshot());
  second.stop();
  third.stop();
  assert.equal(f.timers.size, 0);
  const remount = f.consume("film.mkv");
  assert.strictEqual(remount.seen[0], warmSnapshot);
  assert.equal(f.requests.length, 1);
  remount.stop();
});

test("the last unsubscribe aborts a request and its late response cannot replace a remount's request", async () => {
  const f = fixture();
  const first = f.consume("film.mkv");
  first.stop();
  assert.equal(f.requests[0].signal.aborted, true);
  assert.equal(f.timers.size, 0);
  const next = f.consume("film.mkv");
  assert.equal(f.requests.length, 2);
  await f.respond(0, details("film.mkv", 1));
  assert.equal(next.snapshot().details, null);
  assert.equal(next.snapshot().loading, true);
  await f.respond(1, details("film.mkv", 2));
  assert.equal(next.snapshot().details?.duration, 2);
  next.stop();
});

test("active metadata expires, revalidates without a loading flash, and manual retry bypasses freshness", async () => {
  const f = fixture();
  const consumer = f.consume("film.mkv");
  await f.respond(0, details("film.mkv", 1));
  await f.advance(59_999);
  assert.equal(f.requests.length, 1);
  await f.advance(1);
  assert.equal(f.requests.length, 2);
  assert.equal(consumer.snapshot().details?.duration, 1);
  assert.equal(consumer.snapshot().loading, false);
  await f.respond(1, details("film.mkv", 2));
  f.cache.retry("a", "film.mkv");
  f.cache.retry("a", "film.mkv");
  assert.equal(f.requests.length, 3);
  await f.respond(2, details("film.mkv", 3));
  assert.equal(consumer.snapshot().details?.duration, 3);
  consumer.stop();
});

test("unchanged refreshes extend freshness without notifying subscribers or replacing the snapshot", async () => {
  const f = fixture();
  const first = f.consume("film.mkv");
  const second = f.consume("film.mkv");
  const value = details("film.mkv");
  value.subtitleTracks.push({ index: 1, language: "en", title: "English", codec: "srt", isDefault: false, kind: "text" });
  await f.respond(0, value);
  const snapshot = first.snapshot();
  await f.advance(60_000);
  await f.respond(1, value);
  await f.advance(59_999);
  f.activity();
  assert.equal(f.requests.length, 2);
  assert.strictEqual(first.snapshot(), snapshot);
  assert.equal(first.seen.length, 2);
  assert.equal(second.seen.length, 2);
  await f.advance(1);
  await f.respond(2, { ...value, thumbnailUrl: "/new-thumbnail" });
  assert.equal(first.snapshot().details?.thumbnailUrl, "/new-thumbnail");
  assert.equal(first.seen.length, 3);
  assert.equal(second.seen.length, 3);
  first.stop();
  second.stop();
});

test("changes to track properties, ordering and count reach subscribers", async () => {
  const f = fixture();
  const consumer = f.consume("film.mkv");
  const value = details("film.mkv");
  value.audioTracks.push({ ...value.audioTracks[0], index: 1, language: "en", title: "English", isDefault: false });
  value.subtitleTracks.push({ index: 2, language: "ru", title: "Russian", codec: "srt", isDefault: false, kind: "text" });
  await f.respond(0, value);
  for (const change of [
    () => { value.audioTracks[0].channels = 6; },
    () => { value.audioTracks.reverse(); },
    () => { value.subtitleTracks[0].kind = "bitmap"; },
    () => { value.subtitleTracks.pop(); },
  ]) {
    const previous = consumer.snapshot();
    change();
    f.cache.retry("a", value.path);
    await f.respond(f.requests.length - 1, value);
    assert.notStrictEqual(consumer.snapshot(), previous);
    assert.deepEqual(consumer.snapshot().details, value);
  }
  consumer.stop();
});

test("hidden consumers defer stale refresh but still load new paths and explicit retries", async () => {
  const f = fixture();
  const existing = f.consume("film.mkv");
  await f.respond(0, details("film.mkv", 1));
  f.setVisible(false);
  await f.advance(70_000);
  f.activity();
  assert.equal(f.requests.length, 1);
  const hiddenNew = f.consume("together.mkv");
  assert.equal(f.requests.length, 2);
  await f.respond(1, details("together.mkv"));
  f.cache.retry("a", "film.mkv");
  assert.equal(f.requests.length, 3);
  await f.respond(2, details("film.mkv", 2));
  await f.advance(60_000);
  assert.equal(f.requests.length, 3);
  f.setVisible(true);
  f.activity();
  assert.equal(f.requests.length, 5);
  assert.equal(f.requests.filter(request => request.path === "film.mkv").length, 3);
  assert.equal(existing.snapshot().details?.duration, 2);
  existing.stop();
  hiddenNew.stop();
});

test("visible focus or online activity revalidates stale warm entries, but not fresh entries", async () => {
  const f = fixture();
  const first = f.consume("film.mkv");
  await f.respond(0, details("film.mkv", 1));
  f.activity();
  assert.equal(f.requests.length, 1);
  first.stop();
  f.setVisible(false);
  await f.advance(60_001);
  const hiddenRemount = f.consume("film.mkv");
  assert.equal(hiddenRemount.seen[0].details?.duration, 1);
  assert.equal(hiddenRemount.snapshot().loading, false);
  assert.equal(f.requests.length, 1);
  f.setVisible(true);
  assert.equal(f.requests.length, 2);
  await f.respond(1, details("film.mkv", 2));
  f.activity();
  assert.equal(f.requests.length, 2);
  hiddenRemount.stop();
});

test("source replacement clears old metadata and rejects a late body from the old source version", async () => {
  const f = fixture();
  f.cache.reconcileSources("a", [{ path: "film.mkv", size: 1, modifiedAt: 1 }]);
  const consumer = f.consume("film.mkv");
  await f.respond(0, details("film.mkv", 1));
  f.cache.reconcileSources("a", [{ path: "film.mkv", size: 1, modifiedAt: 1 }]);
  assert.equal(f.requests.length, 1);
  f.cache.retry("a", "film.mkv");
  let finishBody!: (value: unknown) => void;
  const oldResponse = new Response();
  oldResponse.json = () => new Promise(resolve => { finishBody = resolve; });
  f.requests[1].resolve(oldResponse);
  await setImmediate();
  f.setVisible(false);
  f.cache.reconcileSources("a", [{ path: "film.mkv", size: 2, modifiedAt: 1 }]);
  assert.equal(consumer.snapshot().details, null);
  assert.equal(consumer.snapshot().loading, true);
  assert.equal(f.requests[1].signal.aborted, true);
  assert.equal(f.requests.length, 3);
  finishBody(details("film.mkv", 9));
  await setImmediate();
  assert.equal(consumer.snapshot().details, null);
  await f.respond(2, details("film.mkv", 2));
  assert.equal(consumer.snapshot().details?.duration, 2);
  f.cache.reconcileSources("a", [{ path: "film.mkv", size: 2, modifiedAt: 2 }]);
  assert.equal(consumer.snapshot().details, null);
  await f.respond(3, details("film.mkv", 3));
  assert.equal(consumer.snapshot().details?.duration, 3);
  consumer.stop();
});

test("authoritative removals clear known paths, not unknown live paths, and reappearing paths reload", async () => {
  const f = fixture();
  const known = f.consume("known.mkv");
  const live = f.consume("partial.mkv");
  await f.respond(0, details("known.mkv"));
  await f.respond(1, details("partial.mkv"));
  f.cache.reconcileSources("a", [{ path: "known.mkv", size: 1, modifiedAt: 1 }]);
  assert.equal(f.requests.length, 2);
  f.cache.reconcileSources("a", []);
  const removed = known.snapshot();
  assert.equal(removed.details, null);
  assert.ok(removed.error);
  assert.equal(removed.loading, false);
  assert.equal(live.snapshot().details?.path, "partial.mkv");
  f.cache.reconcileSources("a", []);
  assert.strictEqual(known.snapshot(), removed);
  assert.equal(f.requests.length, 2);
  f.cache.reconcileSources("a", [{ path: "known.mkv", size: 2, modifiedAt: 2 }]);
  assert.equal(f.requests.length, 3);
  await f.respond(2, details("known.mkv", 2));
  assert.equal(known.snapshot().details?.duration, 2);
  known.stop();
  live.stop();
});

test("successful deletion immediately clears metadata and aborts an outstanding refresh", async () => {
  const f = fixture();
  const consumer = f.consume("film.mkv");
  await f.respond(0, details("film.mkv"));
  f.cache.retry("a", "film.mkv");
  f.cache.invalidate("a", "film.mkv");
  assert.equal(f.requests[1].signal.aborted, true);
  assert.equal(consumer.snapshot().details, null);
  assert.ok(consumer.snapshot().error);
  await f.respond(1, details("film.mkv", 9));
  assert.equal(consumer.snapshot().details, null);
  await f.advance(120_000);
  assert.equal(f.requests.length, 2);
  f.cache.retry("a", "film.mkv");
  await f.respond(2, details("film.mkv", 2));
  assert.equal(consumer.snapshot().details?.duration, 2);
  consumer.stop();
});

test("account changes handle child-first subscriptions without exposing or accepting old-account metadata", async () => {
  const f = fixture();
  const old = f.consume("film.mkv");
  await f.respond(0, details("film.mkv", 1));
  f.cache.retry("a", "film.mkv");
  const next = f.consume("film.mkv", "b");
  assert.equal(next.seen[0].details, null);
  assert.equal(next.snapshot().details, null);
  assert.equal(f.requests.length, 2);
  f.cache.setAccount("b");
  assert.equal(f.requests[1].signal.aborted, true);
  assert.equal(old.snapshot().details, null);
  assert.equal(f.requests.length, 3);
  await f.respond(1, details("film.mkv", 9));
  assert.equal(next.snapshot().details, null);
  await f.respond(2, details("film.mkv", 2));
  assert.equal(next.snapshot().details?.duration, 2);
  f.cache.reconcileSources("a", [{ path: "film.mkv", size: 3, modifiedAt: 3 }]);
  f.cache.invalidate("a", "film.mkv");
  assert.equal(next.snapshot().details?.duration, 2);
  f.cache.setAccount("a");
  assert.equal(next.snapshot().details, null);
  assert.equal(old.snapshot().details, null);
  assert.equal(f.requests.length, 4);
  await f.respond(3, details("film.mkv", 3));
  assert.equal(old.snapshot().details?.duration, 3);
  f.cache.setAccount("");
  assert.equal(old.snapshot().details, null);
  assert.equal(f.cache.getSnapshot("", "film.mkv").loading, false);
  old.stop();
  next.stop();
});

test("inactive LRU eviction retains recently used entries and never evicts active consumers", async () => {
  const f = fixture(2);
  const pinned = f.consume("pinned.mkv");
  await f.respond(0, details("pinned.mkv"));
  const first = f.consume("a.mkv");
  await f.respond(1, details("a.mkv"));
  first.stop();
  const second = f.consume("b.mkv");
  await f.respond(2, details("b.mkv"));
  second.stop();
  const touch = f.consume("a.mkv");
  assert.equal(f.requests.length, 3);
  touch.stop();
  const third = f.consume("c.mkv");
  await f.respond(3, details("c.mkv"));
  third.stop();
  const warm = f.consume("a.mkv");
  assert.equal(warm.seen[0].details?.path, "a.mkv");
  assert.equal(f.requests.length, 4);
  assert.equal(pinned.snapshot().details?.path, "pinned.mkv");
  const evicted = f.consume("b.mkv");
  assert.equal(evicted.snapshot().details, null);
  assert.equal(f.requests.length, 5);
  assert.equal(f.requests[4].path, "b.mkv");
  pinned.stop();
  warm.stop();
  evicted.stop();
});

test("network and server errors retain valid cached metadata with an honest error state", async () => {
  const f = fixture();
  const consumer = f.consume("film.mkv");
  await f.respond(0, details("film.mkv"));
  const cached = consumer.snapshot().details;
  f.cache.retry("a", "film.mkv");
  f.requests[1].reject(new TypeError("offline"));
  await setImmediate();
  assert.strictEqual(consumer.snapshot().details, cached);
  assert.ok(consumer.snapshot().error);
  assert.equal(consumer.snapshot().loading, false);
  f.cache.retry("a", "film.mkv");
  await f.respond(2, {}, 503);
  assert.strictEqual(consumer.snapshot().details, cached);
  assert.match(consumer.snapshot().error, /503/);
  consumer.stop();
});

for (const status of [401, 403, 404]) {
  test(`HTTP ${status} cannot expose previously cached metadata`, async () => {
    const f = fixture();
    const consumer = f.consume("film.mkv");
    await f.respond(0, details("film.mkv"));
    f.cache.retry("a", "film.mkv");
    await f.respond(1, {}, status);
    assert.equal(consumer.snapshot().details, null);
    assert.ok(consumer.snapshot().error);
    assert.equal(consumer.snapshot().loading, false);
    f.cache.retry("a", "film.mkv");
    await f.respond(2, details("film.mkv", 2));
    assert.equal(consumer.snapshot().details?.duration, 2);
    consumer.stop();
  });
}

test("malformed or mismatched metadata remains rejected, including on a warm revalidation", async () => {
  const valid = details("film.mkv");
  const invalid: unknown[] = [
    { ...valid, path: "other.mkv" },
    { ...valid, duration: -1 },
    { ...valid, width: "1920" },
    { ...valid, audioTracks: [{ ...valid.audioTracks[0], index: -1 }] },
    { ...valid, audioTracks: [{ ...valid.audioTracks[0], channels: "2" }] },
    { ...valid, subtitleTracks: [{ index: 1, language: "en", title: "", codec: "srt", isDefault: false, kind: "unknown" }] },
    { ...valid, thumbnailUrl: null },
  ];
  for (const value of invalid) {
    const f = fixture();
    const consumer = f.consume("film.mkv");
    await f.respond(0, valid);
    f.cache.retry("a", "film.mkv");
    await f.respond(1, value);
    assert.equal(consumer.snapshot().details, null);
    assert.match(consumer.snapshot().error, /некорректные/);
    assert.equal(consumer.snapshot().loading, false);
    consumer.stop();
  }
  const f = fixture();
  const consumer = f.consume("film.mkv");
  f.requests[0].resolve(new Response("not JSON"));
  await setImmediate();
  assert.equal(consumer.snapshot().details, null);
  assert.match(consumer.snapshot().error, /некорректные/);
  consumer.stop();
});

test("request timeout settles even if transport ignores abort, and its late response is ignored", async () => {
  const f = fixture();
  const consumer = f.consume("film.mkv");
  await f.respond(0, details("film.mkv", 1));
  f.cache.retry("a", "film.mkv");
  await f.advance(30_000);
  assert.equal(f.requests[1].signal.aborted, true);
  assert.equal(consumer.snapshot().details?.duration, 1);
  assert.match(consumer.snapshot().error, /вовремя/);
  assert.equal(consumer.snapshot().loading, false);
  f.cache.retry("a", "film.mkv");
  await f.respond(1, details("film.mkv", 9));
  assert.equal(consumer.snapshot().details?.duration, 1);
  await f.respond(2, details("film.mkv", 2));
  assert.equal(consumer.snapshot().details?.duration, 2);
  consumer.stop();
});
