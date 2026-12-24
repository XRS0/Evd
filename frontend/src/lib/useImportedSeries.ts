import { useEffect, useMemo, useState } from "react";
import type { TorrentItem, VideoItem } from "./listSnapshots";
import { importedEpisodes, matchPlayerFile, nextRoomEpisode, type ImportedSeries } from "./playerEpisodes";

// Only fetch the manifest for a real library file with no matching torrent.
export function useImportedSeries(path: string | undefined, library: VideoItem[]) {
  const active = useMemo(() => path && library.some(video => video.path === path) ? path : undefined, [path, library]);
  const [manifest, setManifest] = useState<{ path: string; series: ImportedSeries[] } | null>(null);

  // The server verifies one episode at a time. If a replacement appears while
  // watching its neighbour, recheck the manifest instead of guessing its path.
  const needsRead = useMemo(() => {
    if (!active || active !== manifest?.path) return !!active;
    const pending = manifest.series.flatMap(item => item.paths).filter(path => typeof path === "string" && /\.mkv$/i.test(path));
    if (!pending.length) return false;
    const present = new Set(library.map(video => video.path));
    return pending.some(path => !present.has(path) && present.has(path.replace(/\.mkv$/i, ".mp4")));
  }, [active, manifest, library]);

  useEffect(() => {
    if (!active) { setManifest(null); return; }
    if (!needsRead) return;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 10_000);
    const load = async () => {
      try {
        const response = await fetch("/api/settings/verified-import/series", {
          signal: controller.signal, credentials: "include", cache: "no-store",
        });
        if (!response.ok) return;
        const data: { series: ImportedSeries[] } = await response.json();
        if (controller.signal.aborted || !Array.isArray(data?.series)) return;
        const series = data.series.filter(item => Array.isArray(item?.paths) && item.paths.includes(active));
        setManifest({ path: active, series });
      } catch {
        // Optional navigation must not interrupt playback when the manifest is unavailable.
      } finally {
        window.clearTimeout(timeout);
      }
    };
    void load();
    return () => { controller.abort(); window.clearTimeout(timeout); };
  }, [active, needsRead]);

  return useMemo(() => active && manifest?.path === active
    ? importedEpisodes(manifest.series, active, library) : undefined, [active, manifest, library]);
}

export function useNextRoomEpisode(torrents: TorrentItem[], path: string | undefined, library: VideoItem[]) {
  const torrent = useMemo(() => path ? matchPlayerFile(torrents, { path })?.torrent : undefined, [torrents, path]);
  const imported = useImportedSeries(torrent ? undefined : path, library);
  return useMemo(() => torrent ? nextRoomEpisode([torrent], path, library) : imported?.next,
    [torrent, path, library, imported]);
}
