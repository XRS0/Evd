import type { AudioTrack } from "./media";
import { groupEpisodes } from "./episodes";
import type { TorrentItem, VideoItem } from "./listSnapshots";
import { episodeAction, matchPlayerFile, type importedEpisodes } from "./playerEpisodes";

const maxEpisodes = 512;
const pathKey = (path: string) => path.includes("\\") ? path.replace(/\\/g, "/") : path;
const normalize = (value: string) => value.normalize().toLowerCase().replace(/[\s._-]+/g, " ").trim();
const marker = /(?:^|[\s._(\[-])(?:s(\d{1,2})[ ._-]*e(\d{1,4})|(\d{1,2})[xх](\d{1,2}))(?=$|[\s._)\]-])/iu;

// For files without a torrent or manifest, require the same immediate folder,
// series title and release suffix. Bare episode numbers at the root are ambiguous.
function identify(path: string, expectedTitle?: string) {
  const slash = path.lastIndexOf("/");
  const name = path.slice(slash + 1);
  if (!/\.(?:mp4|mkv|avi|mov)$/i.test(name)) return;
  const stem = name.slice(0, name.lastIndexOf("."));
  const token = marker.exec(stem);
  if (!token) return;
  const title = normalize(stem.slice(0, token.index));
  if ((!title && slash < 0) || (expectedTitle !== undefined && title !== expectedTitle)) return;
  const release = normalize(stem.slice(token.index + token[0].length));
  if (marker.test(release)) return;
  const season = Number(token[1] ?? token[3]);
  const episode = Number(token[2] ?? token[4]);
  return { title, release, order: season * 10_000 + episode };
}

function localSiblings(available: Map<string, VideoItem>, path: string, current: VideoItem) {
  const series = identify(path);
  if (!series) return [current];
  const folder = path.slice(0, path.lastIndexOf("/") + 1);
  const slots = new Map<number, VideoItem | null>([[series.order, current]]);
  for (const [candidate, video] of available) {
    if (!candidate.startsWith(folder) || candidate.lastIndexOf("/") !== folder.length - 1) continue;
    const item = identify(candidate, series.title);
    if (!item || item.order === series.order || item.release !== series.release) continue;
    // Two editions occupying the same slot cannot be distinguished reliably.
    slots.set(item.order, slots.has(item.order) ? null : video);
  }
  return Array.from(slots).sort(([a], [b]) => a - b).flatMap(([, video]) => video ? [video] : []);
}

// Remote selection is playback-only. Return current library objects without
// synthesizing torrent IDs, file indexes or actions that could start a download.
export function remoteEpisodes(
  active: Parameters<typeof matchPlayerFile>[1],
  videos: VideoItem[],
  torrents: TorrentItem[],
  imported?: ReturnType<typeof importedEpisodes>,
): VideoItem[] {
  if (!active?.path) return [];
  const path = pathKey(active.path);
  const available = new Map<string, VideoItem>();
  for (const video of videos) {
    if (video.size > 0) available.set(pathKey(video.path), video);
  }
  // The library poll can lag behind a selection change or an interrupted download.
  for (const torrent of torrents) {
    for (const file of torrent.files) {
      if (!file.wanted || episodeAction(file, torrent.status) !== "play") available.delete(pathKey(file.path || file.name));
    }
  }
  const current = available.get(path);
  if (!current) return [];

  const match = matchPlayerFile(torrents, active);
  const groups = match ? groupEpisodes(match.torrent.files) : imported?.groups;
  let episodes: VideoItem[];
  if (groups) {
    episodes = [];
    for (const group of groups) {
      for (const file of group.files) {
        const key = pathKey(file.path || file.name);
        const video = available.get(key);
        if (video) {
          episodes.push(video);
          available.delete(key);
        }
      }
    }
  } else {
    if (active.torrentId !== undefined || active.torrentFileIndex !== undefined) return [current];
    episodes = localSiblings(available, path, current);
  }

  const position = episodes.indexOf(current);
  if (position < 0) return [current];
  if (episodes.length <= maxEpisodes) return episodes;
  // The remote protocol caps the list. Keep the playing episode in the window.
  const start = Math.max(0, Math.min(position - maxEpisodes / 2, episodes.length - maxEpisodes));
  return episodes.slice(start, start + maxEpisodes);
}

// Stream numbers are local to each file. Reuse an explicit voice selection
// only if the next episode identifies exactly one matching track.
type Voice = Pick<AudioTrack, "index" | "title" | "language">;
export function matchingVoice(selected: Voice | undefined, choices: Voice[]) {
  if (!selected) return;
  const title = normalize(selected.title);
  const language = normalize(selected.language);
  if (!title && (!language || language === "und")) return;
  const matches = choices.filter(track => normalize(track.language) === language && normalize(track.title) === title);
  return matches.length === 1 ? matches[0].index : undefined;
}
