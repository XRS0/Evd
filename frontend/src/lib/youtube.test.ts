import assert from "node:assert/strict";
import test from "node:test";
import { videoID, audioLabel } from "./youtube";

test("YouTube preview accepts only links to a specific video", () => {
  for (const url of ["https://youtu.be/abc12345678?si=1", "https://www.youtube.com/watch?v=abc12345678&list=1", "https://m.youtube.com/shorts/abc12345678"]) assert.equal(videoID(url), "abc12345678");
  for (const url of ["https://youtu.be/x", "https://youtube.com/playlist?list=1", "https://youtube.com.evil.test/watch?v=abc12345678"]) assert.equal(videoID(url), "");
});

test("compressed audio is distinguished from the main language track", () => {
  assert.match(audioLabel({id:"ru-drc", language:"ru", label:"DRC", bitrate:128, bytes:0}), /Русский · ровная громкость · 128/);
});
