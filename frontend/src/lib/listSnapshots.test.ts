import assert from "node:assert/strict";
import { test } from "node:test";
import { videoSnapshot, torrentSnapshot, torrentStatusLabel } from "./listSnapshots";

test("identical library polls preserve list identity across API name formats", () => {
  const first = videoSnapshot([
    { Name: "A", Path: "/a", Size: 10, ModifiedAt: 20 },
    { Name: "B", Path: "/b", Size: 30, ModifiedAt: 40 },
  ], []);
  const copy = structuredClone(first);
  assert.equal(videoSnapshot(copy, first), first);

  copy[1].modifiedAt++;
  const changed = videoSnapshot(copy, first);
  assert.notEqual(changed, first);
  assert.equal(changed[0], first[0]);
  assert.equal(changed[1].modifiedAt, 41);
  assert.equal(first[1].modifiedAt, 40);
  assert.deepEqual(videoSnapshot([copy[1], copy[0]], first), [copy[1], copy[0]]);
  assert.deepEqual(videoSnapshot([copy[0]], first), [copy[0]]);
  assert.deepEqual(videoSnapshot([], first), []);
  assert.deepEqual(videoSnapshot(copy, first.slice(0, 1)), copy);
});

test("torrent snapshots retain unchanged files and reflect nested edits without mutating old data", () => {
  const first = torrentSnapshot([
    { ID: 1, ETA: 30, Files: [
      { Index: 0, Path: "a", Size: 10, Wanted: true },
      { Index: 1, Path: "b", Size: 15 },
    ] },
    { ID: 2, Status: "stopped" },
  ]);
  assert.equal(first[0].eta, 30);
  const copy = structuredClone(first);
  assert.equal(torrentSnapshot(copy, first), first);
  copy[0].rateDownload = 100;
  const faster = torrentSnapshot(copy, first);
  assert.notEqual(faster, first);
  assert.equal(faster[0].files, first[0].files);
  assert.equal(faster[1], first[1]);
  copy[0].files[0].wanted = false;
  const changed = torrentSnapshot(copy, faster);
  assert.notEqual(changed, faster);
  assert.equal(changed[0].files[0].wanted, false);
  assert.equal(first[0].files[0].wanted, true);
  assert.equal(changed[0].files[1], first[0].files[1]);
  assert.equal(changed[1], first[1]);
  assert.throws(() => torrentSnapshot([{ ID: 1, Files: {} as [] }], first));
});

test("each normalized field can independently invalidate a row", () => {
  const videos = videoSnapshot([{}], []);
  const video = { name: "Film", path: "film.mp4", size: 15, modifiedAt: 12 };
  for (const [key, value] of Object.entries(video)) {
    const change = { [key]: value };
    const next = videoSnapshot([change], videos);
    assert.notEqual(next[0], videos[0], key);
    assert.deepEqual(next[0], { ...videos[0], ...change });
  }

  const previous = torrentSnapshot([{ files: [{}] }]);
  const torrent = {
    id: 3, name: "Series", displayName: "Season", status: "downloading", percentDone: 0.6, progress: 60,
    rateDownload: 300, eta: 30, sizeWhenDone: 10, downloadedEver: 6, addedDate: 25, isFinished: true,
  };
  for (const [key, value] of Object.entries(torrent)) {
    const next = torrentSnapshot([{ [key]: value, files: [{}] }], previous);
    assert.notEqual(next[0], previous[0], key);
    assert.deepEqual(next[0], { ...previous[0], [key]: value });
    assert.equal(next[0].files, previous[0].files);
  }

  const file = { index: 4, name: "A", path: "a.mkv", size: 10, bytesCompleted: 6, wanted: true, progress: 60, streamable: true };
  for (const [key, value] of Object.entries(file)) {
    const next = torrentSnapshot([{ files: [{ [key]: value }] }], previous);
    assert.notEqual(next[0].files[0], previous[0].files[0], key);
    assert.deepEqual(next[0].files[0], { ...previous[0].files[0], [key]: value });
  }
});

test("empty, zero and false camel case fields override legacy values, including nested files", () => {
  const videos = videoSnapshot([{}], []);
  assert.equal(videoSnapshot([{ Name: "old", Path: "/old", Size: 1, ModifiedAt: 2, ...videos[0] }], videos), videos);
  const previous = torrentSnapshot([{ files: [{}] }]);
  assert.equal(torrentSnapshot([{
    ID: 5, ETA: 30, IsFinished: true, DisplayName: "old", ...previous[0],
    files: [{ Index: 1, Size: 5, Wanted: true, Streamable: true, Progress: 80, ...previous[0].files[0] }],
  }], previous), previous);
});

test("adding, removing and reordering episodes preserves the unchanged file prefix", () => {
  const a = { Index: 0, Path: "a" }, b = { Index: 1, Path: "b" }, c = { Index: 2, Path: "c" };
  const initial = torrentSnapshot([{ Files: [a, b] }]);
  const extended = torrentSnapshot([{ Files: [a, b, c] }], initial);
  assert.equal(extended[0].files[1], initial[0].files[1]);
  const reordered = torrentSnapshot([{ Files: [a, c, b] }], extended);
  assert.deepEqual(reordered[0].files.map(file => file.path), ["a", "c", "b"]);
  const shorter = torrentSnapshot([{ Files: [a] }], reordered);
  assert.equal(shorter[0].files.length, 1);
  assert.equal(shorter[0].files[0], initial[0].files[0]);
  assert.equal(initial[0].files.length, 2);
});

test("torrent labels distinguish queue state from activity and never interpret prototype keys", () => {
  assert.equal(torrentStatusLabel("CHECKING"), "Проверка");
  assert.notEqual(torrentStatusLabel("download_wait"), torrentStatusLabel("downloading"));
  assert.equal(torrentStatusLabel("__proto__"), "Неизвестно");
});
