import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { prepareVideoSource, type PreparationStatus } from "./prepareVideoSource";
import { getResumeTime } from "./utils";

const originalFetch = globalThis.fetch;
const originalPerformance = globalThis.performance;
const originalWindow = globalThis.window;
let now = 0;
let timerId = 0;
const timers = new Map<number, { at: number; callback: () => void }>();

beforeEach(() => {
  now = 0;
  timerId = 0;
  timers.clear();
  Object.defineProperty(globalThis, "performance", { configurable: true, value: { now: () => now } });
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    setTimeout(callback: () => void, milliseconds: number) {
      const id = ++timerId;
      timers.set(id, { at: now + milliseconds, callback });
      return id;
    },
    clearTimeout(id: number) { timers.delete(id); },
  } });
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  Object.defineProperty(globalThis, "performance", { configurable: true, value: originalPerformance });
  Object.defineProperty(globalThis, "window", { configurable: true, value: originalWindow });
});

async function advance(milliseconds: number) {
  now += milliseconds;
  for (const [id, timer] of [...timers]) {
    if (timer.at <= now) { timers.delete(id); timer.callback(); }
  }
  await setImmediate();
}

function json(value: unknown) {
  return new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });
}

test("aborted request cannot publish even if transport resolves after abort", async () => {
  let finish!: (response: Response) => void;
  globalThis.fetch = () => new Promise<Response>(resolve => { finish = resolve; });
  const controller = new AbortController();
  const statuses: PreparationStatus[] = [];
  const pending = prepareVideoSource("film.mkv", controller.signal, status => statuses.push(status), { audioIndex: 2 });
  const rejected = assert.rejects(pending, { name: "AbortError" });
  controller.abort();
  finish(json({ id: "stale", status: "ready", url: "/stale" }));
  await rejected;
  assert.ok(!statuses.some(status => ["loading", "ready", "error"].includes(status.phase)));
  assert.equal(timers.size, 0);
});

test("aborting a poll clears timers without publishing an error", async () => {
  globalThis.fetch = async () => json({ id: "waiting", status: "queued", phase: "queued", progress: 0 });
  const controller = new AbortController();
  const statuses: PreparationStatus[] = [];
  const pending = prepareVideoSource("film.mkv", controller.signal, status => statuses.push(status), { audioIndex: 1 });
  const rejected = assert.rejects(pending, { name: "AbortError" });
  await advance(0);
  assert.equal(timers.size, 1);
  controller.abort();
  await rejected;
  assert.equal(timers.size, 0);
  assert.ok(!statuses.some(status => status.phase === "error"));
});

test("core estimates require observed stable progress and a real duration", async () => {
  let progress = 10;
  globalThis.fetch = async input => String(input).startsWith("/api/media/details") ? json({ duration: 1000 }) : json({ ready: false, state: "processing", progress: progress++ });
  const controller = new AbortController();
  const statuses: PreparationStatus[] = [];
  const pending = prepareVideoSource("long.mkv", controller.signal, status => statuses.push(status));
  const rejected = assert.rejects(pending, { name: "AbortError" });
  await advance(0);
  for (let index = 0; index < 16; index++) await advance(1200);
  assert.ok(statuses.every(status => status.etaSeconds === null));
  await advance(1200);
  const estimated = statuses[statuses.length - 1];
  assert.ok(estimated.speed !== null && estimated.speed > 0 && estimated.speed < 1000 / 120);
  assert.ok(estimated.etaSeconds !== null && estimated.etaSeconds > 0);
  controller.abort();
  await rejected;
  assert.equal(timers.size, 0);
});

test("coarse long-job progress keeps its estimate between advances but detects a real stall", async () => {
  let frozenProgress: number | null = null;
  globalThis.fetch = async input => String(input).startsWith("/api/media/details")
    ? json({ duration: 6060 })
    : json({ ready: false, state: "processing", progress: frozenProgress ?? 10 + Math.floor(now / 60000) });
  const controller = new AbortController();
  const statuses: PreparationStatus[] = [];
  const pending = prepareVideoSource("coarse-long.mkv", controller.signal, status => statuses.push(status));
  const rejected = assert.rejects(pending, { name: "AbortError" });
  await advance(0);
  await advance(60000);
  await advance(60000);
  assert.ok(statuses.every(status => status.speed === null && status.etaSeconds === null));
  await advance(60000);
  const advancing = statuses[statuses.length - 1];
  assert.ok(advancing.speed !== null && advancing.speed > 0);
  assert.ok(advancing.etaSeconds !== null && advancing.etaSeconds > 0);
  frozenProgress = 13;
  await advance(30000);
  const betweenAdvances = statuses[statuses.length - 1];
  assert.equal(betweenAdvances.progress, advancing.progress);
  assert.equal(betweenAdvances.speed, advancing.speed);
  assert.ok(betweenAdvances.etaSeconds !== null && betweenAdvances.etaSeconds > 0 && betweenAdvances.etaSeconds < advancing.etaSeconds!);
  await advance(240000);
  const stalled = statuses[statuses.length - 1];
  assert.equal(stalled.speed, null);
  assert.equal(stalled.etaSeconds, null);
  controller.abort();
  await rejected;
  assert.equal(timers.size, 0);
});

test("failed selected preparation terminates polling and exposes an error state", async () => {
  let calls = 0;
  globalThis.fetch = async () => { calls++; return json({ id: "broken", status: "failed", error: "Audio stream no longer exists" }); };
  const statuses: PreparationStatus[] = [];
  await assert.rejects(prepareVideoSource("film.mkv", new AbortController().signal, status => statuses.push(status), { audioIndex: 8 }), Error);
  await advance(10000);
  assert.equal(calls, 1);
  assert.equal(statuses[statuses.length - 1].phase, "error");
});

test("completed history starts over while unfinished history resumes", () => {
  assert.equal(getResumeTime({ currentTime: 300, duration: 1000, completed: true }), 0);
  assert.equal(getResumeTime({ currentTime: 300, duration: 1000, completed: false }), 300);
});

test("ready sources never request duration for a nonexistent conversion", async () => {
  for (const direct of [true, false]) {
    const calls: string[] = [];
    globalThis.fetch = async input => {
      calls.push(String(input));
      return json({ ready: true, direct });
    };
    const source = await prepareVideoSource("my film.mp4", new AbortController().signal, () => {});
    assert.equal(source.kind, direct ? "direct" : "vod");
    assert.deepEqual(calls, ["/api/mp4-start/my%20film.mp4"]);
    assert.equal(timers.size, 0);
  }
});

test("one optional duration request starts when progress advances and ends with playback preparation", async () => {
  const controller = new AbortController();
  const metadataSignals: AbortSignal[] = [];
  let progress = 10;
  globalThis.fetch = async (input, init) => {
    if (String(input).startsWith("/api/media/details")) {
      metadataSignals.push(init!.signal!);
      return new Promise<Response>(() => {});
    }
    return json({ ready: false, state: "processing", progress });
  };
  const pending = prepareVideoSource("film.mkv", controller.signal, () => {});
  const rejected = assert.rejects(pending, { name: "AbortError" });
  await advance(0);
  await advance(1200);
  assert.equal(metadataSignals.length, 0);
  progress++;
  await advance(1200);
  progress++;
  await advance(1200);
  assert.equal(metadataSignals.length, 1);
  assert.equal(metadataSignals[0].aborted, false);
  controller.abort();
  await rejected;
  assert.equal(metadataSignals[0].aborted, true);
  assert.equal(timers.size, 0);
});
