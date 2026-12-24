import { torrentStatusLabel, type TorrentFile, type TorrentItem } from "./listSnapshots";

export const torrentFilters = {
  all: "Все торренты",
  waiting: "Нужен выбор",
  active: "В работе",
  paused: "На паузе",
  ready: "Есть скачанные",
};
export type TorrentFilter = keyof typeof torrentFilters;
const pathOrder = new Intl.Collator("ru", { numeric: true, sensitivity: "base" });

// Find the first playable episode in one pass. The full season grouping and
// sort are only needed once the user opens a torrent.
function earlier(file: TorrentFile, previous?: TorrentFile) {
  if (!previous) return true;
  if (file.streamable !== previous.streamable) return file.streamable;
  return pathOrder.compare(file.path || file.name, previous.path || previous.name) < 0;
}

// Transmission rounds file progress to the nearest percent, including 99.5 → 100.
// Only a fully downloaded file may go through normal playback and preparation.
const complete = (file: TorrentFile) => file.size > 0 && file.bytesCompleted >= file.size;
export function fileProgress(file: Pick<TorrentFile, "size" | "bytesCompleted">) {
  if (file.size <= 0) return 0;
  if (file.bytesCompleted >= file.size) return 100;
  return Math.max(0, Math.min(99, Math.round(file.bytesCompleted / file.size * 100)));
}

export function torrentSummary(torrent: Pick<TorrentItem, "status" | "files">) {
  const status = torrent.status.toLowerCase();
  const running = status !== "stopped" && status !== "paused";
  const checking = status === "checking" || status === "check_wait";
  let selected: TorrentFile | undefined;
  let ready: TorrentFile | undefined;
  let selectedReady: TorrentFile | undefined;
  let completed = 0;
  let selectedCount = 0;
  let selectedCompleted = 0;
  let size = 0;
  let bytesCompleted = 0;
  let totalSize = 0;
  let totalCompleted = 0;
  for (const file of torrent.files) {
    const done = complete(file);
    const bytes = Math.min(file.size, file.bytesCompleted);
    totalSize += file.size;
    totalCompleted += bytes;
    if (file.wanted) {
      selectedCount++;
      if (done) {
        selectedCompleted++;
        if (earlier(file, selectedReady)) selectedReady = file;
      }
      size += file.size;
      bytesCompleted += bytes;
      if (!done && earlier(file, selected)) selected = file;
    }
    if (done) {
      completed++;
      if (!selectedCount && earlier(file, ready)) ready = file;
    }
  }
  selected ??= selectedReady;
  const waiting = !selected && completed < torrent.files.length;
  const current = selectedReady?.streamable ? selectedReady : selected ?? ready;
  if (!selected) {
    size = totalSize;
    bytesCompleted = totalCompleted;
  }
  const progress = fileProgress({ size, bytesCompleted });
  const active = checking || (running && !!selected && progress < 100);
  const paused = !running && !!selected && progress < 100;
  const label = checking ? torrentStatusLabel(status)
    : !torrent.files.length ? "Нет видео"
    : waiting ? (torrent.files.length === 1 ? "Выберите файл" : "Выберите файлы")
    : progress === 100 ? (status === "seeding" || status === "seed_wait" ? torrentStatusLabel(status) : "Скачано")
    : paused ? "На паузе" : torrentStatusLabel(status);
  return { selected, current, running, active, paused, waiting, progress, label, completed,
    selectedCount, selectedCompleted, size, bytesCompleted };
}

// The app receives immutable snapshots. A change to any episode replaces
// the files array, while speed/ETA updates keep it. Weak keys let old seasons
// be collected when the queue no longer references them.
const summaries = new WeakMap<TorrentFile[], { status: string; value: ReturnType<typeof torrentSummary> }>();

export function snapshotSummary(torrent: TorrentItem) {
  const cached = summaries.get(torrent.files);
  if (cached?.status === torrent.status) return cached.value;
  const value = torrentSummary(torrent);
  summaries.set(torrent.files, { status: torrent.status, value });
  return value;
}

// Keep only explicit edits. Fresh polling snapshots can update other episodes
// while the user moves between seasons or searches within a large torrent.
export type TorrentEdits = ReadonlyMap<number, boolean>;

export function editFiles(edits: TorrentEdits | undefined, files: TorrentFile[], checked: boolean): TorrentEdits {
  const next = new Map(edits);
  for (const file of files) {
    if (file.wanted === checked) next.delete(file.index);
    else next.set(file.index, checked);
  }
  return next;
}

export function downloadSelection(files: TorrentFile[], edits?: TorrentEdits) {
  const indexes: number[] = [];
  let remaining = 0;
  let removed = 0;
  let added = 0;
  for (const file of files) {
    const checked = edits?.get(file.index) ?? file.wanted;
    if (checked) {
      indexes.push(file.index);
      remaining += Math.max(0, file.size - file.bytesCompleted);
      if (!file.wanted) added++;
    } else if (file.wanted) removed++;
  }
  return { indexes, remaining, removed, added };
}

const normalize = (text: string) => text.toLowerCase().replace(/ё/g, "е");
export function fileSearch(torrent: TorrentItem, query: string) {
  const search = normalize(query.trim());
  return !search || normalize(torrent.displayName).includes(search) || normalize(torrent.name).includes(search) ? "" : search;
}

export function filterFiles(files: TorrentFile[], query: string, readyOnly = false) {
  const search = normalize(query.trim());
  if (!search && !readyOnly) return files;
  return files.filter(file => (!readyOnly || complete(file)) && (!search || normalize(file.path || file.name).includes(search)));
}

export function filterTorrents(torrents: TorrentItem[], filter: TorrentFilter, query: string) {
  if (filter === "all" && !query.trim()) return torrents;
  return torrents.filter(torrent => {
    if (filter !== "all") {
      const row = snapshotSummary(torrent);
      if (filter === "ready" ? !row.completed : !row[filter]) return false;
    }
    const search = fileSearch(torrent, query);
    return !search || torrent.files.some(file => normalize(file.path || file.name).includes(search));
  });
}

export function playbackAction(torrent: TorrentItem, file: TorrentFile) {
  if (!file.streamable) return "unavailable";
  if (fileProgress(file) === 100) return "play";
  // A selection starts the torrent and enables sequential download in one request.
  if (!file.wanted) return "select";
  return torrentSummary(torrent).running ? "stream" : "resume";
}

export function validateTorrentImport(files: FileList | readonly Pick<File, "name" | "size">[]) {
  if (files.length !== 1) return "Выберите один файл .torrent.";
  const file = files[0];
  if (!file.name.toLowerCase().endsWith(".torrent")) return "Выберите файл с расширением .torrent.";
  if (!file.size) return "Файл .torrent пуст.";
  if (file.size > 5 * 1024 * 1024) return "Размер файла .torrent не должен превышать 5 МБ.";
  return "";
}
