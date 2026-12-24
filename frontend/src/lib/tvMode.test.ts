import assert from "node:assert/strict";
import { test } from "node:test";
import { tvTransition } from "./tvMode";

test("only the received launch can expand the corresponding player after navigation", () => {
  assert.equal(tvTransition("inline", true, "/library", "cast", "cast"), "stay");
  assert.equal(tvTransition("inline", true, "/player", "cast", "old"), "stay");
  assert.equal(tvTransition("inline", true, "/player", "cast", "cast"), "open");
  assert.equal(tvTransition("waiting", true, "/settings/", "cast", "cast"), "stay");
  assert.equal(tvTransition("waiting", true, "/player", "cast", "cast"), "open");
});

test("episode changes and history returns respect the current display choice", () => {
  assert.equal(tvTransition("playing", true, "/player", "", "next"), "stay");
  assert.equal(tvTransition("inline", true, "/player", "", "next"), "stay");
  assert.equal(tvTransition("inline", true, "/player", "", "cast"), "stay");
  assert.equal(tvTransition("inline", true, "/player", "new", "new"), "open");
});

test("navigation, local playback and rooms release the TV screen", () => {
  assert.equal(tvTransition("playing", true, "/player", ""), "exit");
  assert.equal(tvTransition("playing", true, "/overview", "", "cast"), "exit");
  assert.equal(tvTransition("waiting", true, "/library", ""), "exit");
  assert.equal(tvTransition("waiting", false, "/settings", ""), "exit");
  assert.equal(tvTransition("inline", false, "/player", "cast", "cast"), "exit");
});
