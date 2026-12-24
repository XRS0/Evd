import type { TorrentFile, TorrentItem } from "./listSnapshots";
import { fileProgress } from "./torrentQueue";

type TimerHost = {
  setTimeout: (callback: () => void, milliseconds: number) => number;
  clearTimeout: (timer: number) => void;
};

type ForegroundPollingOptions = {
  request: (signal: AbortSignal) => Promise<void>;
  interval: () => number;
  isCurrent: () => boolean;
  isForeground: () => boolean;
  timers?: TimerHost;
  waitForForeground?: boolean;
};

export function createForegroundPoller(options: ForegroundPollingOptions) {
  const timers = options.timers ?? {
    setTimeout: (callback: () => void, milliseconds: number) => window.setTimeout(callback, milliseconds),
    clearTimeout: (timer: number) => window.clearTimeout(timer),
  };
  type Flight = { controller: AbortController; repeat: boolean; promise: Promise<void> };
  let running = false;
  let timer: number | null = null;
  let active: Flight | null = null;

  const isCurrent = () => running && options.isCurrent();
  const clearTimer = () => {
    if (timer !== null) timers.clearTimeout(timer);
    timer = null;
  };
  const schedule = () => {
    clearTimer();
    if (!isCurrent() || !options.isForeground()) return;
    timer = timers.setTimeout(() => {
      timer = null;
      if (options.isForeground()) void request(false);
    }, options.interval());
  };
  const request = (repeatAfterCurrent: boolean): Promise<void> => {
    if (!isCurrent()) return Promise.resolve();
    if (active) {
      // A mutation may have completed after the current snapshot began. Read
      // once more afterwards; focus/online events only join the current read.
      if (repeatAfterCurrent) active.repeat = true;
      return active.promise;
    }
    clearTimer();
    const flight: Flight = { controller: new AbortController(), repeat: false, promise: Promise.resolve() };
    active = flight;
    flight.promise = Promise.resolve().then(async () => {
      do {
        if (!isCurrent() || flight.controller.signal.aborted) return;
        flight.repeat = false;
        try {
          await options.request(flight.controller.signal);
        } catch {
          // Endpoint callbacks own their error UI. Failed reads must not stop
          // future scheduled reads or a refresh queued by a completed mutation.
        }
      } while (flight.repeat);
    }).finally(() => {
      if (active !== flight) return;
      active = null;
      schedule();
    });
    return flight.promise;
  };

  return {
    start() {
      if (running) return;
      running = true;
      // Account lists bootstrap immediately. Background jobs can wait for visibility.
      if (!options.waitForForeground || options.isForeground()) void request(false);
    },
    stop() {
      running = false;
      clearTimer();
      active?.controller.abort();
      active = null;
    },
    refresh: () => request(true),
    foregroundChanged() {
      clearTimer();
      if (options.isForeground()) void request(false);
    },
  };
}

export const isForeground = () => document.visibilityState === "visible" && navigator.onLine;

export function observeForeground(...pollers: ReturnType<typeof createForegroundPoller>[]) {
  const changed = () => {
    for (const poller of pollers) poller.foregroundChanged();
  };
  for (const poller of pollers) poller.start();
  window.addEventListener("focus", changed);
  window.addEventListener("online", changed);
  window.addEventListener("offline", changed);
  document.addEventListener("visibilitychange", changed);
  return () => {
    for (const poller of pollers) poller.stop();
    window.removeEventListener("focus", changed);
    window.removeEventListener("online", changed);
    window.removeEventListener("offline", changed);
    document.removeEventListener("visibilitychange", changed);
  };
}

type TorrentActivity = Pick<TorrentItem, "status" | "percentDone" | "isFinished"> & { files?: TorrentFile[] };

export function torrentRefreshInterval(torrents: readonly TorrentActivity[]): number {
  const active = torrents.some(torrent => {
    const status = torrent.status.toLowerCase();
    if (status === "checking" || status === "check_wait") return true;
    if (status !== "downloading" && status !== "download_wait") return false;
    // Skip summary sorting and title comparisons for a background timer.
    if (torrent.files?.length) return torrent.files.some(file => file.wanted && fileProgress(file) < 100);
    return !torrent.isFinished && torrent.percentDone < 1;
  });
  return active ? 3500 : 15_000;
}

function hasNewlyCompletedFile(previous: TorrentFile[], next: TorrentFile[]): boolean {
  if (previous === next) return false;
  // Snapshots reuse unchanged file objects. Only index the old list if a
  // changed row is actually complete, and match by Transmission's file ID.
  let byIndex: Map<number, TorrentFile> | undefined;
  return next.some((file, position) => {
    if (file === previous[position] || fileProgress(file) !== 100) return false;
    byIndex ??= new Map(previous.map(old => [old.index, old]));
    const old = byIndex.get(file.index);
    return !!old && old.path === file.path && fileProgress(old) < 100;
  });
}

export function hasNewlyCompletedTorrent(
  previous: readonly (TorrentActivity & { id: number })[],
  next: readonly (TorrentActivity & { id: number })[],
): boolean {
  if (previous === next || !previous.length || !next.length) return false;
  const byId = new Map(previous.map(item => [item.id, item]));
  return next.some(item => {
    const old = byId.get(item.id);
    if (!old || old === item) return false;
    // One video can finish while the rest of the torrent is still downloading.
    // Aggregate progress may already have rounded up to 1 before the final byte.
    if (old.files?.length && item.files?.length) return hasNewlyCompletedFile(old.files, item.files);
    return !old.isFinished && old.percentDone < 1 && (item.isFinished || item.percentDone >= 1);
  });
}
