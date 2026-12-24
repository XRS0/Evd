import assert from "node:assert/strict";
import { test } from "node:test";
import { episodeAction, importedEpisodes, matchPlayerFile, nextRoomEpisode, wantedWithEpisode } from "./playerEpisodes";
import { torrentSnapshot } from "./listSnapshots";

const torrents = torrentSnapshot([{ id: 21, files: [
  { index: 4, path: "Show/S01/01.mp4", size: 10, bytesCompleted: 10, wanted: true, streamable: true },
  { index: 9, path: "Show/S01/02.mp4", size: 10, bytesCompleted: 3, wanted: true, streamable: true },
  { index: 17, path: "Show/S02/01.mp4", size: 1000, bytesCompleted: 999, wanted: false, streamable: true },
  { index: 19, path: "Show/S02/02.mp4", size: 10, bytesCompleted: 10, wanted: false },
] }]);
const files = torrents[0].files;

test("the player matches exact library paths across seasons and rejects stale torrent identifiers", () => {
  assert.equal(matchPlayerFile(torrents, { path: "Show/S02/01.mp4" })?.file, files[2]);
  assert.equal(matchPlayerFile(torrents, { path: "Show\\S01\\01.mp4" })?.file, files[0]);
  assert.equal(matchPlayerFile(torrents, { path: "01.mp4" }), undefined);
  assert.equal(matchPlayerFile(torrents, { path: files[0].path, torrentId: 21, torrentFileIndex: 17 }), undefined);
  assert.equal(matchPlayerFile(torrents, { path: files[0].path, torrentId: 31 }), undefined);
});

test("adding a new episode preserves both completed and in-progress wanted indexes", () => {
  assert.deepEqual(wantedWithEpisode(files, 17), [4, 9, 17]);
  assert.deepEqual(wantedWithEpisode(files, 4), [4, 9]);
  assert.deepEqual(files.map(item => item.wanted), [true, true, false, false]);
});

test("the episode picker distinguishes complete, missing, queued, paused and unselected files", () => {
  assert.equal(episodeAction(files[0], "stopped"), "play");
  assert.equal(episodeAction(files[1], "stopped"), "resume");
  assert.equal(episodeAction(files[1], "downloading"), "pending");
  assert.equal(episodeAction(files[2], "downloading"), "add");
  assert.equal(episodeAction(files[3], "downloading"), "unavailable");
});

test("the room can advance only to its immediate, complete, available library episode", () => {
  const available = { ...files[1], bytesCompleted: files[1].size };
  const full = [{ ...torrents[0], files: [available, files[0], files[2]] }];
  assert.equal(nextRoomEpisode(full, files[0].path, files), available);
  assert.equal(nextRoomEpisode(full, files[0].path, []), undefined);
  assert.equal(nextRoomEpisode(torrents, files[0].path, files), undefined);
  assert.equal(nextRoomEpisode(full, files[1].path, files), undefined);
  assert.equal(nextRoomEpisode(full, files[2].path, files), undefined);
});

const paths = ["Сериал/S02/01.mp4", "Сериал/S01/03.mp4", "Сериал/S01/01.mp4", "Сериал/S01/02.mp4"];
const videos = paths.map(path => ({ path, name: path.split("/").pop()!, size: 12, modifiedAt: 123 }));

test("imported episodes retain the season order and return real library videos without torrent IDs", () => {
  const series = importedEpisodes([{ paths }], paths[2], videos);
  assert.deepEqual(series?.groups.map(group => group.label), ["Сезон 1", "Сезон 2"]);
  assert.equal(series?.position, 0);
  assert.equal(series?.total, 4);
  assert.equal(series?.next, videos[3]);
  assert.equal(importedEpisodes([{ paths }], paths[1], videos)?.next, videos[0]);
  assert.equal(importedEpisodes([{ paths }], paths[0], videos)?.next, undefined);
});

test("an absent library episode stays a gap rather than advancing to the next available video", () => {
  const remaining = videos.slice(0, 3);
  const series = importedEpisodes([{ paths }], paths[2], remaining);
  assert.equal(series?.next, undefined);
  assert.deepEqual(series?.groups.flatMap(group => group.files), [videos[2], videos[1], videos[0]]);
  assert.equal(importedEpisodes([{ paths }], paths[3], remaining), undefined);
  assert.equal(importedEpisodes([{ paths }], paths[0], [videos[0]]), undefined);
});

test("imported series require an exact and unambiguous active path", () => {
  assert.equal(importedEpisodes([{ paths }], "01.mp4", videos), undefined);
  assert.equal(importedEpisodes([{ paths }, { paths: paths.slice(0, 2) }], paths[0], videos), undefined);
  assert.equal(importedEpisodes([{ paths: [...paths, paths[0]] }], paths[0], videos), undefined);
  assert.equal(importedEpisodes([], paths[0], videos), undefined);
});

test("explicit numbering gaps within an imported release allow manual choice but no automatic suggestion", () => {
  for (const pair of [
    ["Сериал/S01/01.mp4", "Сериал/S01/03.mp4"],
    ["Шоу.S01E01.mp4", "Шоу.S01E03.mp4"],
    ["Шоу.S01E08.mp4", "Шоу.S02E02.mp4"],
    ["Шоу.S01E08.mp4", "Шоу.S03E01.mp4"],
  ]) {
    const library = pair.map(path => ({ ...videos[0], path }));
    const series = importedEpisodes([{ paths: pair }], pair[0], library);
    assert.ok(series);
    assert.equal(series.next, undefined);
  }
});
