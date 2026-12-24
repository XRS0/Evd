import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeRoomSnapshot } from "./roomSnapshot";
import type { RoomMessage, RoomSnapshot } from "./watchRoom";

function message(id: number, createdAt = id): RoomMessage {
  return { id: String(id), userId: "a", username: "A", text: "Message " + id, createdAt };
}

function room(changes: Partial<RoomSnapshot> = {}): RoomSnapshot {
  return {
    id: "room", ownerId: "a", videoPath: "movie.mkv", status: "playing", currentTime: 30,
    basePositionSec: 20, playbackRate: 1, stateVersion: 4, mediaVersion: 2, presenceVersion: 6,
    waitForEveryone: true, controlMode: "host", controlVersion: 3, serverTimestampMs: 1000, updatedAt: 2000,
    members: [{ id: "a", username: "A", status: "ready", bufferedAheadSec: 10, latencyMs: 5 }],
    messages: [message(1), message(2)],
    ...changes,
  };
}

test("the first snapshot is used directly and late events from a different room are ignored", () => {
  const first = room();
  assert.equal(mergeRoomSnapshot(null, first), first);
  assert.equal(mergeRoomSnapshot(first, room({ id: "other", stateVersion: 90, members: [] }), true), first);
});

test("duplicate events reuse the room and unchanged lists survive playback updates", () => {
  const previous = room();
  assert.equal(mergeRoomSnapshot(previous, room()), previous);
  assert.equal(mergeRoomSnapshot(previous, room({ currentTime: 100 })), previous);
  const paused = mergeRoomSnapshot(previous, room({ stateVersion: 5, status: "paused", currentTime: 45 }));
  assert.equal(paused.status, "paused");
  assert.equal(paused.currentTime, 45);
  assert.equal(paused.messages, previous.messages);
  assert.equal(paused.members, previous.members);
  const updated = mergeRoomSnapshot(paused, room({ presenceVersion: 7, updatedAt: 3000 }));
  assert.equal(updated.presenceVersion, 7);
  assert.equal(updated.updatedAt, 3000);
  assert.equal(updated.members, paused.members);
  assert.equal(updated.status, "paused");
});

test("rejoining refreshes only the current position at the same playback version", () => {
  const previous = room();
  const incoming = room({ currentTime: 300, basePositionSec: 90, status: "paused", controlMode: "everyone" });
  const refreshed = mergeRoomSnapshot(previous, incoming, true);
  assert.deepEqual(refreshed, { ...previous, currentTime: 300 });
  assert.equal(previous.currentTime, 30);
  assert.equal(incoming.status, "paused");
  assert.equal(mergeRoomSnapshot(refreshed, incoming, true), refreshed);
  assert.equal(mergeRoomSnapshot(refreshed, room({ stateVersion: 3, currentTime: 10 }), true), refreshed);
});

test("new playback cannot roll back newer policy, members or chat", () => {
  const previous = room();
  const next = room({
    stateVersion: 5, mediaVersion: 3, videoPath: "episode2.mkv", currentTime: 0,
    controlVersion: 1, controlMode: "everyone", presenceVersion: 4, members: [], messages: [],
  });
  const merged = mergeRoomSnapshot(previous, next);
  assert.deepEqual(merged, { ...previous, stateVersion: 5, mediaVersion: 3, videoPath: "episode2.mkv", currentTime: 0 });
  assert.equal(merged.messages, previous.messages);
  assert.equal(merged.members, previous.members);
});

test("older playback can carry newer policy, presence or chat without rewinding the player", () => {
  const previous = room();
  const next = room({
    stateVersion: 3, status: "paused", currentTime: 0, controlVersion: 4, controlMode: "everyone",
    presenceVersion: 7, members: [], messages: [message(1), message(2), message(3)], updatedAt: 1000,
  });
  const merged = mergeRoomSnapshot(previous, next, true);
  assert.deepEqual(merged, {
    ...previous, controlVersion: 4, controlMode: "everyone", presenceVersion: 7, members: [], messages: next.messages,
  });
});

test("rolling chat windows keep server order even when all messages share a timestamp", () => {
  const window = (start: number) => Array.from({ length: 200 }, (_, index) => message(start + index, 1000));
  const previous = room({ messages: window(0) });
  const next = room({ messages: window(1) });
  const merged = mergeRoomSnapshot(previous, next);
  assert.equal(merged.messages, next.messages);
  assert.equal(merged.messages.length, 200);
  assert.equal(merged.members, previous.members);
  assert.equal(mergeRoomSnapshot(merged, previous), merged);
  assert.equal(mergeRoomSnapshot(merged, room({ messages: [message(999, 999)] })), merged);
  assert.equal(mergeRoomSnapshot(merged, room({ messages: window(1) })), merged);
});

test("matching IDs do not conceal changes to messages or member telemetry", () => {
  const previous = room();
  const next = room();
  next.messages[0].text = "Updated";
  next.members[0].bufferedAheadSec = 20;
  const merged = mergeRoomSnapshot(previous, next);
  assert.equal(merged.messages, next.messages);
  assert.equal(merged.members, next.members);
});
