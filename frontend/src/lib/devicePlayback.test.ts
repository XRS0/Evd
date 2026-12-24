import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  bindPlayer, controlPlayer, hasRemote, observePlayback, playbackChanged, subscribeToRemote,
  type RemoteCommand, type RemoteState,
} from "./devicePlayback";

const paused: RemoteState = {
  status: "paused", mediaId: "episode-2", title: "Episode 2", position: 15, duration: 120,
  volume: 0.6, muted: false, audioIndex: null, audioTracks: [], episodeIndex: null, episodes: [],
};

test("remote commands must match both account and current media, even after a late unmount", () => {
  const commands: RemoteCommand[] = [];
  const player = { account: "alice", read: () => paused, apply: (command: RemoteCommand) => commands.push(command) };
  const unbindOld = bindPlayer({ ...player, mediaId: "episode-1" });
  const unbind = bindPlayer({ ...player, mediaId: paused.mediaId });
  unbindOld();
  const command: RemoteCommand = { mediaId: paused.mediaId, action: "seek", value: 30 };
  try {
    controlPlayer("bob", command);
    controlPlayer("alice", { ...command, mediaId: "episode-1" });
    controlPlayer("alice", command);
  } finally { unbind(); }
  controlPlayer("alice", command);
  assert.deepEqual(commands, [command]);
});

// Run scheduled callbacks explicitly, including the async publish completion.
function fakeWindow(t: TestContext) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  const jobs = new Map<number, () => void>();
  let id = 0;
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    setTimeout(callback: () => void) { jobs.set(++id, callback); return id; },
    clearTimeout(key: number) { jobs.delete(key); },
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  });
  return {
    jobs,
    async run() {
      const job = jobs.entries().next().value;
      assert.ok(job, "expected scheduled work");
      jobs.delete(job[0]);
      await job[1]();
    },
  };
}

test("paused updates collapse to the latest state, suppress repeats and stop on unsubscribe", async t => {
  const clock = fakeWindow(t);
  const sent: RemoteState[] = [];
  const changes: boolean[] = [];
  let release!: () => void;
  const first = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)).state);
    if (sent.length === 1) await first;
    return new Response(null, { status: 204 });
  });
  let state = paused;
  const unbind = bindPlayer({ account: "alice", mediaId: state.mediaId, read: () => state, apply() {} });
  const unsubscribe = subscribeToRemote(() => changes.push(hasRemote()));
  const stop = observePlayback("alice", "screen", "token");
  try {
    const publishing = clock.run();
    for (const position of [20, 25, 30]) {
      state = { ...state, position };
      playbackChanged();
    }
    assert.equal(sent.length, 1);
    release();
    await publishing;
    await clock.run();
    assert.equal(clock.jobs.size, 0, "paused players do not poll");
    playbackChanged();
    await clock.run();
    assert.deepEqual(sent.map(item => item.position), [15, 30]);
    playbackChanged();
  } finally {
    release();
    stop();
    unsubscribe();
    unbind();
  }
  playbackChanged();
  assert.equal(clock.jobs.size, 0);
  assert.deepEqual(changes, [true, false]);
});
