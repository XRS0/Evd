import assert from "node:assert/strict";
import test from "node:test";
import { cursorAtMessage, messagesAfterCursor } from "./chatReadState";
import type { RoomMessage } from "./watchRoom";

const messages: RoomMessage[] = [
  { id: "a", userId: "host", username: "Host", text: "first", createdAt: 100 },
  { id: "b", userId: "viewer", username: "Viewer", text: "second", createdAt: 100 },
  { id: "c", userId: "host", username: "Host", text: "third", createdAt: 101 },
];

test("returning to a room keeps the first unread even when messages share a timestamp", () => {
  const cursor = cursorAtMessage(messages, 0);
  assert.deepEqual(messagesAfterCursor(messages, cursor).map(message => message.id), ["b", "c"]);
});

test("trimming read messages does not drop unread messages with equal timestamps", () => {
  const cursor = cursorAtMessage(messages, 0);
  assert.deepEqual(messagesAfterCursor(messages.slice(1), cursor).map(message => message.id), ["b", "c"]);
});

test("a read cursor survives complete history trimming without notifying older messages", () => {
  const cursor = cursorAtMessage(messages, 2);
  const next = [{ id: "d", userId: "viewer", username: "Viewer", text: "new", createdAt: 102 }];
  assert.deepEqual(messagesAfterCursor([...messages.slice(0, 1), ...next], cursor), next);
});
