import { test } from "node:test";
import assert from "node:assert/strict";
import { episodeOption, groupEpisodes } from "./episodes";
import { torrentSnapshot } from "./listSnapshots";

function videoFiles(...paths: string[]) {
  return torrentSnapshot([{ files: paths.map((path, i) => ({ index: i * 3, name: path, path })) }])[0].files;
}

test("sorts seasons and numbered episodes without changing real Transmission IDs or source order", () => {
  const files = videoFiles("Series/Z.S10E03.mp4", "Series/A.S2E10.webm", "Series/Z.S02E02.mkv", "Series/S02E01.mkv");
  const groups = groupEpisodes(files);
  assert.deepEqual(groups.map(group => group.label), ["Сезон 2", "Сезон 10"]);
  assert.deepEqual(groups[0].files, [files[3], files[2], files[1]]);
  assert.deepEqual(files.map(file => file.index), [0, 3, 6, 9]);
});

test("Russian and English season folders, special episodes and natural numeric ordering", () => {
  const files = videoFiles("Сериал/Season 10/3.mkv", "Сериал/2 сезон/10.mkv", "Сериал/2 сезон/2.mkv",
    "Сериал/Сезон 01/Серия 3.mkv", "Сериал/Season 00/Extras.mp4");
  const groups = groupEpisodes(files);
  assert.deepEqual(groups.map(group => group.label), ["Сезон 0", "Сезон 1", "Сезон 2", "Сезон 10"]);
  assert.deepEqual(groups[2].files, [files[2], files[1]]);
  assert.equal(groupEpisodes([files[3]])[0].label, "Сезон 1");
});

test("keeps editions in separate folders and does not mistake resolution or codecs for seasons", () => {
  const files = videoFiles("Показ/Дубляж/1x03.mp4", "Показ/Дубляж/1x02.mp4", "Показ/Оригинал/1x02.mp4",
    "Показ/Дополнения/Трейлер.1920x1080.x264.mp4");
  const groups = groupEpisodes(files);
  assert.deepEqual(groups.map(group => group.label), ["Дополнения", "Дубляж · Сезон 1", "Оригинал · Сезон 1"]);
  assert.deepEqual(groups[1].files, [files[1], files[0]]);
  assert.deepEqual(groupEpisodes([]), []);
});

test("keeps selections stable on progress refresh and handles Cyrillic release names", () => {
  const files = videoFiles("Шоу.Сезон.2.Серия.10.mp4", "Шоу.Сезон.2.Серия.2.mp4", "Шоу.Сезон.1.Серия.1.mp4");
  const groups = groupEpisodes(files);
  assert.deepEqual(groups.map(group => group.label), ["Сезон 1", "Сезон 2"]);
  assert.deepEqual(groups[1].files, [files[1], files[0]]);
  assert.equal(groupEpisodes(files.map(file => ({ ...file, bytesCompleted: 42 })))[1].key, groups[1].key);
});

test("episode options keep season and episode visible before long filenames", () => {
  assert.equal(episodeOption("Сериал/У самого берега S02E03.mkv", "Скачано"), "Сезон 2 · Серия 3 · Скачано · У самого берега S02E03.mkv");
  assert.equal(episodeOption("Сезон 1/Серия 3.mp4", "32%"), "Серия 3 · 32% · Серия 3.mp4");
  assert.equal(episodeOption("Фильм.1920x1080.x264.mp4", "Скачано"), "Фильм.1920x1080.x264.mp4 · Скачано");
});
