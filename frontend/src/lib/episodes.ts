import type { TorrentFile } from "./listSnapshots";

type EpisodeFile = Pick<TorrentFile, "path" | "name" | "index">;
export type EpisodeGroup<File extends EpisodeFile = TorrentFile> = { key: string; label: string; files: File[] };
const collator = new Intl.Collator("ru", { numeric: true, sensitivity: "base" });

// A season in a filename takes precedence over a parent such as "Seasons 1–3".
// Ignore dimensions and codec names (1920x1080, x264) when parsing NxNN.
function episodeNumber(name: string) {
  const match = /(?:^|[^\p{L}\d])s(\d{1,2})[ ._-]*e(\d{1,4})(?!\d)/iu.exec(name)
    ?? /(?:^|[^\p{L}\d])(\d{1,2})[xх](\d{1,2})(?!\d)/iu.exec(name);
  if (match) return { season: Number(match[1]), number: Number(match[2]) };
  const season = /(?:^|[^\p{L}\d])(?:сезон|season|s)[ ._-]*(\d{1,2})(?!\d)/iu.exec(name)
    ?? /(?:^|[^\p{L}\d])(\d{1,2})[ ._-]*(?:сезон|season)(?!\p{L})/iu.exec(name);
  const number = /(?:^|[^\p{L}\d])(?:серия|episode|ep|e)[ ._-]*(\d{1,4})(?!\d)/iu.exec(name);
  return { season: season ? Number(season[1]) : null, number: number ? Number(number[1]) : null };
}

// Some imports have a gap in the release itself. Only infer gaps from explicit
// episode labels or a numeric filename; unnumbered titles follow manifest order.
function episodePosition(path: string) {
  const parts = path.split(/[\\/]/);
  const name = parts.pop()!;
  const { season, number } = episodeNumber(name);
  const numeric = /^(\d{1,4})\.[^.]+$/.exec(name);
  return {
    season: season ?? episodeNumber(parts.at(-1) ?? "").season,
    number: number ?? (numeric ? Number(numeric[1]) : null),
  };
}

export function hasEpisodeGap(current: string, next: string) {
  const a = episodePosition(current);
  const b = episodePosition(next);
  if (a.season !== null && b.season !== null && a.season !== b.season) {
    return b.season !== a.season + 1 || (b.number !== null && b.number !== 1);
  }
  return a.number !== null && b.number !== null && b.number !== a.number + 1;
}

// Show the distinguishing part before the title gets truncated on small screens.
export function episodeOption(path: string, state: string) {
  const name = path.split(/[\\/]/).pop() || path;
  const { season, number } = episodeNumber(name);
  if (number === null) return `${name} · ${state}`;
  const label = season === null ? `Серия ${number}` : `Сезон ${season} · Серия ${number}`;
  return `${label} · ${state} · ${name}`;
}

export function groupEpisodes<File extends EpisodeFile>(files: File[]): EpisodeGroup<File>[] {
  const rows = files.map(file => {
    const parts = (file.path || file.name).split(/[\\/]/);
    const name = parts.pop()!;
    return { file, parts, name, ...episodeNumber(name) };
  });
  let shared = 0;
  while (shared < (rows[0]?.parts.length ?? 0) && rows.every(row => row.parts[shared] === rows[0].parts[shared])) shared++;

  const groups = new Map<string, { label: string; entries: typeof rows }>();
  for (const row of rows) {
    const folders = row.parts.slice(shared);
    const leaf = row.parts.at(-1);
    const folderSeason = leaf ? episodeNumber(leaf).season : null;
    const season = row.season ?? folderSeason;
    if (folderSeason !== null) folders.pop();
    const prefix = folders.join(" / ");
    const key = JSON.stringify([row.parts, season]);
    const label = [prefix, season !== null ? `Сезон ${season}` : ""].filter(Boolean).join(" · ") || "Видео";
    const group = groups.get(key) ?? { label, entries: [] };
    group.entries.push(row);
    groups.set(key, group);
  }

  return Array.from(groups, ([key, { label, entries }]) => {
    entries.sort((a, b) => (a.number ?? Infinity) - (b.number ?? Infinity)
      || collator.compare(a.name, b.name) || a.file.index - b.file.index);
    return { key, label, files: entries.map(entry => entry.file) };
  }).sort((a, b) => collator.compare(a.label, b.label));
}
