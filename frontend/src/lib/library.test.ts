import assert from "node:assert/strict";
import { test } from "node:test";
import { filterLibrary, indexLibrary, libraryLists, searchLibrary } from "./library";

const videos = [
  { path: "Путешествия/Озёра.10.WEBRip.mkv", name: "Озёра", size: 15, modifiedAt: 1 },
  { path: "Путешествия/Озёра.2.mp4", name: "Озёра", size: 9, modifiedAt: 4 },
  { path: "Архив/Горы.mp4", name: "Горы", size: 28, modifiedAt: 3 },
];
const index = indexLibrary(videos);
test("library search combines folder, normalized title and filename without mutating the index", () => {
  assert.deepEqual(searchLibrary(index, "  ОЗЕРА пут  10 ", "recent"), [index[0]]);
  assert.deepEqual(searchLibrary(index, "озёра", "title").map(row => row.title), ["Озёра 2", "Озёра 10"]);
  assert.deepEqual(searchLibrary(index, "", "size").map(row => row.video.size), [28, 15, 9]);
  assert.deepEqual(searchLibrary(index, "", "recent").map(row => row.video.modifiedAt), [4, 3, 1]);
  assert.deepEqual(index.map(row => row.video.size), [15, 9, 28]);
});

test("filtering preordered rows matches a fresh search on every keystroke, including ties", () => {
  const rows = indexLibrary([...videos,
    { ...videos[1], path: "Архив/Озёра.2.mp4" },
    { ...videos[0], path: "Архив/Озёра.10.WEBRip.mkv" },
  ]);
  const original = rows.slice();
  for (const order of ["title", "size", "recent"] as const) {
    const ordered = searchLibrary(rows, "", order);
    const initialOrder = ordered.slice();
    assert.equal(filterLibrary(ordered, "  "), ordered);
    for (const query of ["о", "оз", "ОЗЁ", "озера", "озера   2", "АрХиВ 2", "нет совпадений", ""]) {
      assert.deepEqual(filterLibrary(ordered, query), searchLibrary(rows, query, order));
    }
    assert.deepEqual(ordered, initialOrder);
  }
  assert.deepEqual(rows, original);
});

test("library lists handle overlaps, missing videos and playback near the end", () => {
  const history = new Map(videos.map(({ path }, i) => [path, { path, title: "", lastWatchedAt: 0, currentTime: i === 1 ? 98 : 35, duration: 100, completed: i === 2 }]));
  const lists = libraryLists(index, history, new Set(["missing", videos[0].path]));
  assert.deepEqual(lists.continue, [index[0]]);
  assert.deepEqual(lists.watched, [index[2]]);
  assert.deepEqual(lists.later, [index[0]]);
  assert.equal(lists.all.length, 3);
  assert.equal(lists.all, index);
});
