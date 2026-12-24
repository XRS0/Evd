import assert from "node:assert/strict";
import { test } from "node:test";
import { formatTime, parsePlayerTime, readBuffered, seekBounds } from "./playerTime";

const ranges = (...pairs: [number, number][]): TimeRanges => ({
  length: pairs.length, start: index => pairs[index][0], end: index => pairs[index][1],
});

test("time entry accepts seconds, long minutes and hours, including the displayed timestamp", () => {
  for (const seconds of [0, 5, 65, 3600, 5401, 359999]) {
    assert.equal(parsePlayerTime(formatTime(seconds + 0.9)), seconds);
    assert.equal(parsePlayerTime(String(seconds)), seconds);
  }
  assert.equal(parsePlayerTime(" 90:01 "), 5401);
  assert.equal(parsePlayerTime("1:2:3"), 3723);
});

test("time entry rejects invalid fields instead of sending a seek to the room", () => {
  for (const value of ["", " ", "2:", ":30", "1:60", "1:60:00", "1:00:60", "-10", "0x12", "1e2", "1.5", "1:2:3:4", "99999999999999999"]) {
    assert.equal(parsePlayerTime(value), null, value);
  }
  assert.equal(formatTime(Number.NaN), "--:--");
});

test("finite files and moving seekable windows have distinct bounds", () => {
  const seekable = ranges([24, 35], [42, 60]);
  assert.deepEqual(seekBounds({ duration: 123.5, seekable }), { start: 0, end: 123.5 });
  assert.deepEqual(seekBounds({ duration: Infinity, seekable }), { start: 24, end: 60 });
  assert.deepEqual(seekBounds({ duration: NaN, seekable: ranges() }), { start: 0, end: 0 });
});

test("buffered snapshots update only when a segment moves, appears or disappears", () => {
  const initial = readBuffered(ranges([0, 12], [20, 32]), []);
  assert.strictEqual(readBuffered(ranges([0, 12], [20, 32]), initial), initial);
  assert.deepEqual(readBuffered(ranges([2, 12], [20, 34]), initial), [{ start: 2, end: 12 }, { start: 20, end: 34 }]);
  assert.deepEqual(readBuffered(ranges(), initial), []);
});
