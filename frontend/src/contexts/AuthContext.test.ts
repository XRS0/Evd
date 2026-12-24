import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeUser } from "./AuthContext";

test("authentication rejects legacy guest identities and malformed users", () => {
  for (const value of [null, {}, { username: "alice" }, { id: "", username: "alice" }, { id: "  ", username: "alice" }, { id: 123, username: "alice" }, { id: "user_1", username: "" }, { id: "user_1", username: 123 }, { id: "guest_123", username: "alice" }]) {
    assert.equal(normalizeUser(value), null);
  }
});

test("registered accounts named guest remain valid", () => {
  assert.deepEqual(normalizeUser({ id: "user_123", username: "guest" }), { id: "user_123", username: "guest" });
  assert.deepEqual(normalizeUser({ id: "user_456", username: "alice" }), { id: "user_456", username: "alice" });
});
