import assert from "node:assert/strict";
import { test } from "node:test";
import { torrentSnapshot } from "./listSnapshots";
import { importedEpisodes } from "./playerEpisodes";
import { matchingVoice, remoteEpisodes } from "./remoteEpisodes";

const video = (path: string) => ({ path, name: path.split("/").pop()!, size: 1000, modifiedAt: 123 });
const ready = (path: string, index: number) => ({
  path, index, name: path.split("/").pop()!, size: 1000, bytesCompleted: 1000, streamable: true, wanted: true,
});

test("the remote offers only complete, wanted, available torrent files in season order", () => {
  const paths = ["S02/01.mp4", "S01/10.mp4", "S01/02.mp4", "S01/04.mp4", "S01/05.mp4", "S01/06.mp4", "S02/02.mp4"];
  const library = paths.slice(0, -1).map(video);
  const files = paths.map(ready);
  files[3].wanted = false;
  files[4].bytesCompleted = 999;
  files[5].streamable = false;
  const torrents = torrentSnapshot([{ id: 2, files, status: "stopped" }]);
  const before = structuredClone(torrents);
  const result = remoteEpisodes({ path: "S01\\10.mp4", torrentId: 2, torrentFileIndex: 1 }, library, torrents);
  assert.deepEqual(result, [library[2], library[1], library[0]]);
  assert.equal(result[1], library[1]);
  for (const index of [3, 4, 5]) assert.deepEqual(remoteEpisodes(library[index], library, torrents), []);
  assert.deepEqual(remoteEpisodes({ path: paths[1], torrentId: 7 }, library, torrents), [library[1]]);
  assert.deepEqual(torrents, before);
});

test("an import uses its explicit playlist and the latest library objects, not guessed neighbours", () => {
  const library = ["Шоу S01E01.mp4", "Шоу S01E02.mp4", "Архив/Сезон 2/03.mp4", "Архив/Сезон 2/01.mp4"].map(video);
  const imported = importedEpisodes([{ paths: [library[2].path, library[3].path, library[0].path] }], library[0].path, library);
  assert.ok(imported);
  const fresh = library.slice(0, 3).map(item => ({ ...item, modifiedAt: 456 }));
  const result = remoteEpisodes(fresh[0], fresh, [], imported);
  assert.equal(result.length, 2);
  assert.equal(result.find(item => item.path === fresh[2].path), fresh[2]);
  assert.ok(result.includes(fresh[0]));
  const live = torrentSnapshot([{ id: 55, files: [ready(library[0].path, 4), ready(library[1].path, 8)] }]);
  assert.deepEqual(remoteEpisodes(fresh[0], fresh, live, imported), [fresh[0], fresh[1]]);
  assert.deepEqual(remoteEpisodes(fresh[1], fresh, [], imported), [fresh[1]]);
});

test("plain local release files match the same title, directory and edition only", () => {
  const dir = "The.Boys.S01.1080p.BluRay/";
  const episode = (n: string) => dir + "The.Boys.S01E" + n + ".1080p.BluRay.RGzsRutracker.mkv";
  const library = [
    episode("08"), episode("07"), episode("10"), episode("02"),
    episode("09").replace("S01E09", "SpinOff.S01E09"),
    episode("09").replace("S01E09.1080p", "S01E09.720p"),
    episode("09").replace(dir, "Дубликаты/"), episode("09").replace(dir, dir + "Extras/"),
    episode("09").replace(".mkv", ".mkv.part"),
  ].map(video);
  assert.deepEqual(remoteEpisodes(library[1], library, []), [library[3], library[1], library[0], library[2]]);
});

test("Cyrillic siblings have natural numeric order and ambiguous local copies are excluded", () => {
  const library = [
    "Зима S01E10.mp4", "Зима S01E01.mp4", "Зима S01E02.mp4", "Зима S02E01.mkv",
    "Зима S01E03.mkv", "Зима S01E03.mp4", "Зима S01E04.Трейлер.mp4", "Зима.1920x1080.x264.mp4",
    "Зима на юге S01E05.mp4", "Папка/Зима S01E07.mp4", "Зима S01E08.mp4",
  ].map(video);
  const torrents = torrentSnapshot([{ files: [{ ...ready(library[10].path, 2), wanted: false }] }]);
  assert.deepEqual(remoteEpisodes(library[1], library, torrents), [library[1], library[2], library[0], library[3]]);
  assert.deepEqual(remoteEpisodes(library[7], library, []), [library[7]]);
});

test("no playlist is inferred for an ambiguous, standalone or absent current video", () => {
  const library = ["S01E01.mp4", "S01E02.mp4", "Фильм 1.mp4", "Фильм 2.mp4"].map(video);
  for (const current of library) assert.deepEqual(remoteEpisodes(current, library, []), [current]);
  assert.deepEqual(remoteEpisodes(null, library, []), []);
  assert.deepEqual(remoteEpisodes({ path: "S01E03.mp4" }, library, []), []);
  assert.deepEqual(remoteEpisodes(library[0], [{ ...library[0], size: 0 }], []), []);
});

test("the device limit keeps the current episode even near the end of a long playlist", () => {
  const library = Array.from({ length: 600 }, (_, i) => video(`Show S01E${i + 1}.mp4`));
  const result = remoteEpisodes(library[590], library, []);
  assert.equal(result.length, 512);
  assert.deepEqual(result, library.slice(-512));
});

test("the selected dub follows the next episode by name and language only if unambiguous", () => {
  const voice = { index: 1, title: "Студия 1", language: "rus" };
  const tracks = [{ ...voice, index: 3, title: "студия 1" }, { ...voice, title: "Другая студия" }];
  assert.equal(matchingVoice(voice, tracks), 3);
  assert.equal(matchingVoice(voice, [voice, ...tracks]), undefined);
  assert.equal(matchingVoice(voice, [{ ...voice, language: "eng" }]), undefined);
  assert.equal(matchingVoice({ ...voice, title: "", language: "und" }, [{ ...voice, title: "", language: "und" }]), undefined);
});
