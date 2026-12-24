import type { TorrentFile, TorrentItem, VideoItem } from "./listSnapshots";
import { groupEpisodes, hasEpisodeGap } from "./episodes";
import { downloadSelection, fileProgress } from "./torrentQueue";

type ActiveFile = { path: string; torrentId?: number; torrentFileIndex?: number };

// Library videos have no torrent IDs. A filename alone is ambiguous across seasons.
export function matchPlayerFile(torrents: TorrentItem[], active: ActiveFile | null) {
  if (!active?.path) return;
  const path = active.path.replace(/\\/g, "/");
  for (const torrent of torrents) {
    if (active.torrentId !== undefined && active.torrentId !== torrent.id) continue;
    const file = torrent.files.find(item =>
      (active.torrentFileIndex === undefined || item.index === active.torrentFileIndex) &&
      (item.path || item.name).replace(/\\/g, "/") === path);
    if (file) return { torrent, file };
  }
}

// Selection replaces the set in Transmission. Preserve wanted files, even
// completed ones, and use the original file indexes rather than display order.
export function wantedWithEpisode(files: TorrentFile[], index: number) {
  return downloadSelection(files, new Map([[index, true]])).indexes;
}

export function episodeAction(file: TorrentFile, status: string) {
  if (fileProgress(file) === 100) return file.streamable ? "play" : "unavailable";
  if (!file.wanted) return "add";
  return ["stopped", "paused"].includes(status.toLowerCase()) ? "resume" : "pending";
}

// Never skip an unfinished episode or start a download on behalf of the room.
export function nextRoomEpisode(torrents: TorrentItem[], path: string | undefined, library: { path: string }[]) {
  if (!path) return;
  const match = matchPlayerFile(torrents, { path });
  if (!match || match.torrent.files.length < 2) return;
  const ordered = groupEpisodes(match.torrent.files).flatMap(group => group.files);
  const next = ordered[ordered.indexOf(match.file) + 1];
  if (next && episodeAction(next, match.torrent.status) === "play" && library.some(item => item.path === next.path)) return next;
}

export type ImportedSeries = { paths: string[] };

// The manifest keeps the original sequence even after a library file is deleted.
// Find the adjacent path before filtering, so a missing episode never gets skipped.
export function importedEpisodes(series: ImportedSeries[], path: string, library: VideoItem[]) {
  const matches = series.filter(item => Array.isArray(item?.paths) && item.paths.includes(path));
  if (matches.length !== 1) return;
  const { paths } = matches[0];
  const members = new Set(paths);
  if (paths.length < 2 || !paths.every(value => typeof value === "string" && value.length)
    || members.size !== paths.length) return;

  const byPath = new Map(library.filter(video => members.has(video.path)).map(video => [video.path, video]));
  if (!byPath.has(path)) return;
  const orderedGroups = groupEpisodes(paths.map((path, index) => ({ index, name: path, path })));
  const ordered = orderedGroups.flatMap(group => group.files);
  const position = ordered.findIndex(item => item.path === path);
  const adjacent = ordered[position + 1];
  const next = adjacent && !hasEpisodeGap(path, adjacent.path) ? byPath.get(adjacent.path) : undefined;
  const groups = orderedGroups.map(({ key, label, files }) => ({
    key, label, files: files.flatMap(file => {
      const video = byPath.get(file.path);
      return video ? [video] : [];
    }),
  })).filter(group => group.files.length);
  if (!groups.some(group => group.files.some(video => video.path !== path))) return;
  return { groups, position, total: ordered.length, next };
}
