import assert from "node:assert/strict";
import { test } from "node:test";
import { torrentSnapshot, type TorrentFile } from "./listSnapshots";
import { groupEpisodes } from "./episodes";
import { downloadSelection, editFiles, fileProgress, fileSearch, filterFiles, filterTorrents, playbackAction, snapshotSummary, torrentSummary, validateTorrentImport } from "./torrentQueue";

function episode(index: number, bytesCompleted: number, wanted = false): TorrentFile {
  const name = `Сезон/Серия ${index}.mkv`;
  return { index, name, path: name, size: 1000, bytesCompleted, progress: Math.round(bytesCompleted / 10), wanted, streamable: bytesCompleted > 0 };
}

test("a fresh torrent is waiting even when Transmission reports 100% of zero wanted bytes", () => {
  const [fresh, empty] = torrentSnapshot([
    { status: "stopped", progress: 100, percentDone: 1, files: [episode(1, 0), episode(2, 0)] },
    { status: "stopped", files: [] },
  ]);
  assert.equal(torrentSummary(fresh).waiting, true);
  assert.equal(torrentSummary(fresh).progress, 0);
  assert.equal(torrentSummary(fresh).paused, false);
  assert.equal(torrentSummary(empty).waiting, false);
  assert.equal(torrentSummary(empty).label, "Нет видео");
});

test("finishing the selected episode does not require an immediate choice of its unfinished sibling", () => {
  const [torrent] = torrentSnapshot([{ status: "seeding", files: [episode(0, 0), episode(1, 1000, true)] }]);
  const summary = torrentSummary(torrent);
  assert.equal(summary.waiting, false);
  assert.equal(summary.current?.index, 1);
  assert.equal(summary.completed, 1);
  assert.equal(summary.progress, 100);
  assert.equal(summary.active, false);
  assert.equal(summary.label, "Раздача");
  assert.equal(playbackAction(torrent, torrent.files[1]), "play");
});

test("a season without wanted files shows total bytes and offers the first available episode in natural order", () => {
  const files = [10, 2, 1, 3, 5, 6].map(index => ({
    ...episode(index, index === 10 || index === 2 ? 1000 : 0), path: `Show.S01E${index}.mkv`,
  }));
  const summary = torrentSummary({ status: "stopped", files });
  assert.equal(summary.selectedCount, 0);
  assert.equal(summary.completed, 2);
  assert.equal(summary.size, 6000);
  assert.equal(summary.bytesCompleted, 2000);
  assert.equal(summary.progress, 33);
  assert.equal(summary.current?.index, 2);
  files[2].bytesCompleted = 1000;
  assert.equal(torrentSummary({ status: "stopped", files }).current?.index, 2);
  files[2].streamable = true;
  assert.equal(torrentSummary({ status: "stopped", files }).current?.index, 1);
});

test("an unselected complete episode remains accessible alongside a new or waiting download", () => {
  const [torrent] = torrentSnapshot([{ status: "downloading", progress: 100, files: [episode(0, 1000), episode(7, 250, true)] }]);
  const summary = torrentSummary(torrent);
  assert.equal(summary.progress, 25);
  assert.equal(summary.current?.index, 7);
  assert.equal(summary.active, true);
  assert.equal(playbackAction(torrent, torrent.files[0]), "play");
  assert.equal(playbackAction(torrent, torrent.files[1]), "stream");
  assert.deepEqual(filterTorrents([torrent], "ready", ""), [torrent]);
  assert.deepEqual(filterFiles(torrent.files, "СерИя", true), [torrent.files[0]]);
  assert.deepEqual(filterFiles(torrent.files, "Серия 7", true), []);
  torrent.files[1].wanted = false;
  assert.equal(torrentSummary(torrent).waiting, true);
  assert.equal(torrentSummary(torrent).current?.index, 0);
});

test("an incomplete file rounded to 100% still needs a live stream and resumes only when necessary", () => {
  const [torrent] = torrentSnapshot([{ status: "PAUSED", files: [episode(4, 999, true), episode(6, 25), episode(9, 0)] }]);
  const [wanted, partial, missing] = torrent.files;
  assert.equal(wanted.progress, 100);
  assert.equal(fileProgress(wanted), 99);
  assert.equal(torrentSummary(torrent).paused, true);
  assert.equal(playbackAction(torrent, wanted), "resume");
  torrent.status = "downloading";
  assert.equal(playbackAction(torrent, wanted), "stream");
  assert.equal(playbackAction(torrent, partial), "select");
  assert.equal(playbackAction(torrent, missing), "unavailable");
  assert.equal(playbackAction(torrent, { ...episode(10, 1000), streamable: false }), "unavailable");
  assert.equal(fileProgress({ ...missing, size: 0 }), 0);
  assert.equal(fileProgress(episode(8, 1024)), 100);
});

test("multi-file progress is weighted by wanted bytes, not episode count or the file offered for playback", () => {
  const files = [episode(0, 1000, true), { ...episode(3, 500, true), size: 4000 }, episode(8, 999)];
  const summary = torrentSummary({ status: "downloading", files });
  assert.equal(summary.progress, 30);
  assert.equal(summary.selectedCount, 2);
  assert.equal(summary.selectedCompleted, 1);
  assert.equal(summary.current?.index, 0);
  assert.equal(summary.bytesCompleted, 1500);
  assert.equal(summary.size, 5000);
  assert.equal(summary.active, true);
  files[1].bytesCompleted = 3999;
  assert.equal(torrentSummary({ status: "paused", files }).progress, 99);
  files[1].bytesCompleted = 4000;
  assert.equal(torrentSummary({ status: "stopped", files }).progress, 100);
  assert.equal(torrentSummary({ status: "stopped", files }).waiting, false);
});

test("multi-select keeps other seasons while searching and includes files past the visible page", () => {
  const files = Array.from({ length: 64 }, (_, i) => ({
    ...episode(i * 3, 0), path: `Show/S0${i < 50 ? 1 : 2}E${i + 1}.mkv`,
  }));
  const [first, second] = groupEpisodes(files);
  const season = editFiles(undefined, first.files, true);
  const search = filterFiles(second.files, "E63");
  const both = editFiles(season, search, true);
  assert.equal(downloadSelection(files, season).indexes.length, 50);
  assert.equal(downloadSelection(files, both).indexes.length, 51);
  const onlySecond = editFiles(both, first.files, false);
  assert.deepEqual(downloadSelection(files, onlySecond), { indexes: [186], added: 1, removed: 0, remaining: 1000 });
  assert.equal(downloadSelection(files).indexes.length, 0);
  assert.equal(editFiles(onlySecond, search, false).size, 0);
  assert.equal(downloadSelection(files, editFiles(undefined, files, true)).indexes.length, 64);
});

test("quick downloads and partial previews add to existing selections, explicit removals are counted", () => {
  const files = [episode(2, 1000, true), episode(5, 600, true), episode(11, 120), episode(25, 0)];
  assert.deepEqual(downloadSelection(files, new Map([[11, true]])),
    { indexes: [2, 5, 11], added: 1, removed: 0, remaining: 1280 });
  const edit = editFiles(undefined, [files[1]], false);
  files[3].wanted = true; // Another client adds an episode while this draft is open.
  assert.deepEqual(downloadSelection(files, edit),
    { indexes: [2, 25], added: 0, removed: 1, remaining: 1000 });
  assert.equal(downloadSelection(files, editFiles(edit, files, false)).indexes.length, 0);
  assert.equal(playbackAction(torrentSnapshot([{ status: "stopped", files }])[0], files[1]), "resume");
});

test("queue filters preserve backend order and file search preserves original Transmission indexes", () => {
  const torrents = torrentSnapshot([
    { id: 8, name: "Season", displayName: "Ёлки", status: "checking", files: [episode(1, 1000)] },
    { id: 5, name: "Archive", status: "stopped", files: Array.from({ length: 300 }, (_, i) => episode(i * 2, 0)) },
    { id: 4, status: "paused", files: [episode(2, 450, true)] },
    { id: 2, status: "download_wait", files: [episode(3, 0, true)] },
  ]);
  assert.deepEqual(filterTorrents(torrents, "all", " ЕЛКИ "), [torrents[0]]);
  assert.deepEqual(filterTorrents(torrents, "all", "season"), [torrents[0]]);
  assert.deepEqual(filterTorrents(torrents, "active", "СЕЗОН"), [torrents[0], torrents[3]]);
  assert.deepEqual(filterTorrents(torrents, "paused", ""), [torrents[2]]);
  assert.deepEqual(filterTorrents(torrents, "waiting", "серия 598"), [torrents[1]]);
  assert.deepEqual(filterTorrents(torrents, "ready", "серия 598"), []);
  assert.equal(fileSearch(torrents[0], "елки"), "");
  const search = fileSearch(torrents[1], "серия 598");
  assert.deepEqual(filterFiles(torrents[1].files, search).map(file => file.index), [598]);
  assert.equal(filterFiles(torrents[1].files, " "), torrents[1].files);
});

test("the picker and drop zone accept exactly one non-empty torrent up to the backend limit", () => {
  const valid = { name: "Season.TORRENT", size: 5 * 1024 * 1024 };
  assert.equal(validateTorrentImport([valid]), "");
  assert.match(validateTorrentImport([valid, valid]), /один/);
  assert.match(validateTorrentImport([{ ...valid, name: "file.torrent.exe" }]), /расширением/);
  assert.match(validateTorrentImport([{ ...valid, size: 0 }]), /пуст/);
  assert.match(validateTorrentImport([{ ...valid, size: valid.size + 1 }]), /5 МБ/);
});

test("immutable queue summaries follow status and nested file updates but skip speed-only polls", () => {
  const first = torrentSnapshot([{ id: 2, status: "downloading", files: [episode(1, 200, true), episode(2, 0)] }]);
  const summary = snapshotSummary(first[0]);
  assert.equal(summary.progress, 20);
  const faster = torrentSnapshot([{ ...first[0], rateDownload: 980 }], first);
  assert.notEqual(faster[0], first[0]);
  assert.equal(snapshotSummary(faster[0]), summary);
  const paused = torrentSnapshot([{ ...faster[0], status: "stopped" }], faster);
  assert.equal(snapshotSummary(paused[0]).paused, true);
  assert.equal(filterTorrents(paused, "paused", "").length, 1);
  const ready = torrentSnapshot([{ ...paused[0], files: [episode(1, 1000, true), episode(2, 0)] }], paused);
  assert.equal(snapshotSummary(ready[0]).progress, 100);
  assert.equal(filterTorrents(ready, "paused", "").length, 0);
  assert.equal(filterTorrents(ready, "ready", "").length, 1);
  assert.equal(snapshotSummary(first[0]).progress, 20);
});
