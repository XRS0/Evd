import type { MediaDetails } from "./media";

export type MediaDetailsSnapshot = { details: MediaDetails | null; error: string; loading: boolean };
export type MediaDetailsSource = { path: string; size: number; modifiedAt: number };
type Cancel = () => void;
type Options = {
  fetch?: typeof fetch;
  now?: () => number;
  isVisible?: () => boolean;
  schedule?: (callback: () => void, milliseconds: number) => Cancel;
  watchActivity?: (callback: () => void) => Cancel;
  inactiveLimit?: number;
};
type Request = { controller: AbortController; cancelTimeout: Cancel };
type Entry = {
  key: string;
  accountId: string;
  path: string;
  snapshot: MediaDetailsSnapshot;
  listeners: Set<{ notify: () => void }>;
  request: Request | null;
  cancelRefresh: Cancel | null;
  freshUntil: number;
  refreshAt: number;
  removed: boolean;
};

const FRESH_FOR = 60_000;
const REQUEST_TIMEOUT = 30_000;
const INACTIVE_LIMIT = 96;
const EMPTY: MediaDetailsSnapshot = { details: null, error: "", loading: false };
const UNLOADED: MediaDetailsSnapshot = { details: null, error: "", loading: true };
const NOT_FOUND = "Файл не найден. Обновите библиотеку.";
const INVALID_DETAILS = "Сервер вернул некорректные сведения о видео.";
const CONNECTION_ERROR = "Не удалось загрузить сведения о видео. Проверьте соединение и повторите.";

class LoadError extends Error {
  constructor(message: string, readonly keepDetails: boolean) { super(message); }
}

function isMediaDetails(value: unknown): value is MediaDetails {
  if (!value || typeof value !== "object") return false;
  const details = value as Partial<MediaDetails>;
  return typeof details.path === "string"
    && [details.duration, details.width, details.height].every(value => typeof value === "number" && Number.isFinite(value) && value >= 0)
    && typeof details.videoCodec === "string"
    && typeof details.thumbnailUrl === "string"
    && Array.isArray(details.audioTracks)
    && details.audioTracks.every(track => track && Number.isInteger(track.index) && track.index >= 0
      && typeof track.language === "string" && typeof track.title === "string" && typeof track.codec === "string"
      && Number.isFinite(track.channels) && track.channels >= 0 && typeof track.isDefault === "boolean")
    && Array.isArray(details.subtitleTracks)
    && details.subtitleTracks.every(track => track && Number.isInteger(track.index) && track.index >= 0
      && typeof track.language === "string" && typeof track.title === "string" && typeof track.codec === "string"
      && typeof track.isDefault === "boolean" && (track.kind === "text" || track.kind === "bitmap"));
}

// Validated tracks are flat records. Their order matters in the track picker.
function sameTracks<T extends object>(previous: T[], next: T[]): boolean {
  return previous.length === next.length && previous.every((track, index) => {
    for (const key in track) {
      if (track[key] !== next[index][key]) return false;
    }
    return true;
  });
}

function sameDetails(previous: MediaDetails, next: MediaDetails): boolean {
  return previous.path === next.path && previous.duration === next.duration
    && previous.width === next.width && previous.height === next.height
    && previous.videoCodec === next.videoCodec && previous.thumbnailUrl === next.thumbnailUrl
    && sameTracks(previous.audioTracks, next.audioTracks)
    && sameTracks(previous.subtitleTracks, next.subtitleTracks);
}

function watchActivity(callback: () => void): Cancel {
  if (typeof window === "undefined" || typeof document === "undefined") return () => {};
  document.addEventListener("visibilitychange", callback);
  window.addEventListener("focus", callback);
  window.addEventListener("online", callback);
  return () => {
    document.removeEventListener("visibilitychange", callback);
    window.removeEventListener("focus", callback);
    window.removeEventListener("online", callback);
  };
}

/** In-memory metadata only. Account changes discard even warm entries. */
export class MediaDetailsCache {
  private accountId = "";
  private entries = new Map<string, Entry>();
  private inactive = new Map<string, Entry>();
  private sources = new Map<string, MediaDetailsSource>();
  private subscriptions = 0;
  private cancelActivity: Cancel | null = null;

  constructor(private readonly options: Options = {}) {}

  private now = () => this.options.now?.() ?? Date.now();
  private isVisible = () => this.options.isVisible?.() ?? (typeof document === "undefined" || document.visibilityState === "visible");
  private schedule(callback: () => void, milliseconds: number): Cancel {
    if (this.options.schedule) return this.options.schedule(callback, milliseconds);
    const timer = globalThis.setTimeout(callback, milliseconds);
    return () => globalThis.clearTimeout(timer);
  }
  private key(accountId: string, path: string) { return JSON.stringify([accountId, path]); }

  getSnapshot(accountId: string, path?: string): MediaDetailsSnapshot {
    if (!accountId || !path) return EMPTY;
    if (accountId !== this.accountId) return UNLOADED;
    return this.entries.get(this.key(accountId, path))?.snapshot ?? UNLOADED;
  }

  subscribe(accountId: string, path: string | undefined, notify: () => void): Cancel {
    if (!accountId || !path) return () => {};
    const key = this.key(accountId, path);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { key, accountId, path, snapshot: UNLOADED, listeners: new Set(), request: null, cancelRefresh: null, freshUntil: 0, refreshAt: 0, removed: false };
      this.entries.set(key, entry);
    }
    const listener = { notify };
    entry.listeners.add(listener);
    this.inactive.delete(key);
    if (++this.subscriptions === 1) this.cancelActivity = (this.options.watchActivity ?? watchActivity)(this.onActivity);
    this.ensure(entry);
    const subscribedEntry = entry;
    return () => {
      if (!subscribedEntry.listeners.delete(listener)) return;
      if (--this.subscriptions === 0) {
        this.cancelActivity?.();
        this.cancelActivity = null;
      }
      if (subscribedEntry.listeners.size) return;
      this.cancelPending(subscribedEntry);
      this.inactive.delete(key);
      this.inactive.set(key, subscribedEntry);
      this.evictInactive();
    };
  }

  setAccount(accountId: string): void {
    if (accountId === this.accountId) return;
    this.accountId = accountId;
    this.sources.clear();
    this.inactive.clear();
    // A child's subscription can run before its provider's account effect.
    // Retain subscriptions, never data or requests, across that transition.
    for (const [key, entry] of this.entries) {
      this.cancelPending(entry);
      entry.freshUntil = 0;
      entry.refreshAt = 0;
      entry.removed = false;
      this.publish(entry, UNLOADED);
      if (!entry.listeners.size) this.entries.delete(key);
    }
    for (const entry of this.entries.values()) this.ensure(entry);
  }

  reconcileSources(accountId: string, sources: readonly MediaDetailsSource[]): void {
    if (!accountId || accountId !== this.accountId) return;
    const next = new Map(sources.map(source => [source.path, { ...source }]));
    for (const entry of this.entries.values()) {
      if (entry.accountId !== accountId) continue;
      const previous = this.sources.get(entry.path);
      const source = next.get(entry.path);
      if (source && (entry.removed || (previous && (source.size !== previous.size || source.modifiedAt !== previous.modifiedAt)))) {
        this.reset(entry, false);
      } else if (previous && !source) {
        this.reset(entry, true);
      }
    }
    // Unknown/live/partial paths absent from a library snapshot are not deletions.
    this.sources = next;
  }

  invalidate(accountId: string, path: string): void {
    if (!accountId || accountId !== this.accountId) return;
    const entry = this.entries.get(this.key(accountId, path));
    if (entry) this.reset(entry, true);
  }

  retry(accountId: string, path?: string): void {
    if (!path || accountId !== this.accountId) return;
    const entry = this.entries.get(this.key(accountId, path));
    if (entry) this.start(entry);
  }

  private publish(entry: Entry, snapshot: MediaDetailsSnapshot): void {
    const previous = entry.snapshot;
    if (previous.details === snapshot.details && previous.error === snapshot.error && previous.loading === snapshot.loading) return;
    entry.snapshot = snapshot;
    for (const listener of entry.listeners) listener.notify();
  }

  private cancelPending(entry: Entry): void {
    entry.cancelRefresh?.();
    entry.cancelRefresh = null;
    const request = entry.request;
    entry.request = null;
    request?.cancelTimeout();
    request?.controller.abort();
  }

  private reset(entry: Entry, removed: boolean): void {
    this.cancelPending(entry);
    entry.freshUntil = 0;
    entry.refreshAt = 0;
    entry.removed = removed;
    this.publish(entry, removed ? { details: null, error: NOT_FOUND, loading: false } : UNLOADED);
    if (!removed) this.ensure(entry);
  }

  private evictInactive(): void {
    const limit = Math.max(0, this.options.inactiveLimit ?? INACTIVE_LIMIT);
    while (this.inactive.size > limit) {
      const oldest = this.inactive.entries().next().value as [string, Entry];
      this.inactive.delete(oldest[0]);
      this.entries.delete(oldest[0]);
    }
  }

  private ensure(entry: Entry): void {
    if (entry.accountId !== this.accountId || !entry.listeners.size || entry.removed || entry.request) return;
    // Missing metadata is still needed by persistent hidden Together consumers.
    if (!entry.snapshot.details || (this.isVisible() && this.now() >= entry.freshUntil)) this.start(entry);
    else this.scheduleRefresh(entry);
  }

  private scheduleRefresh(entry: Entry): void {
    entry.cancelRefresh?.();
    entry.cancelRefresh = null;
    if (!entry.listeners.size || entry.accountId !== this.accountId || entry.removed || entry.request || !this.isVisible()) return;
    entry.cancelRefresh = this.schedule(() => {
      entry.cancelRefresh = null;
      if (this.isVisible()) this.start(entry);
    }, Math.max(0, entry.refreshAt - this.now()));
  }

  private onActivity = (): void => {
    for (const entry of this.entries.values()) {
      if (entry.accountId !== this.accountId || !entry.listeners.size) continue;
      entry.cancelRefresh?.();
      entry.cancelRefresh = null;
      if (this.isVisible()) this.ensure(entry);
    }
  };

  private start(entry: Entry): void {
    if (!entry.listeners.size || entry.accountId !== this.accountId || entry.request) return;
    entry.cancelRefresh?.();
    entry.cancelRefresh = null;
    const request: Request = { controller: new AbortController(), cancelTimeout: () => {} };
    entry.request = request;
    this.publish(entry, { details: entry.snapshot.details, error: "", loading: !entry.snapshot.details });
    const current = () => entry.request === request && entry.accountId === this.accountId;
    const fail = (message: string, keepDetails: boolean) => {
      if (!current()) return;
      entry.request = null;
      request.cancelTimeout();
      entry.refreshAt = this.now() + FRESH_FOR;
      this.publish(entry, { details: keepDetails ? entry.snapshot.details : null, error: message, loading: false });
      this.scheduleRefresh(entry);
    };
    request.cancelTimeout = this.schedule(() => {
      if (!current()) return;
      request.controller.abort();
      fail("Сервер не ответил вовремя. Попробуйте ещё раз.", true);
    }, REQUEST_TIMEOUT);
    void (async () => {
      try {
        const response = await (this.options.fetch ?? globalThis.fetch)(`/api/media/details?path=${encodeURIComponent(entry.path)}`, {
          credentials: "same-origin",
          cache: "no-store",
          signal: request.controller.signal,
        });
        if (!current()) return;
        if (!response.ok) {
          const message = response.status === 401 || response.status === 403 ? "Войдите снова, чтобы загрузить сведения о видео."
            : response.status === 404 ? NOT_FOUND
              : `Не удалось получить сведения о видео (HTTP ${response.status}).`;
          throw new LoadError(message, response.status >= 500);
        }
        let details: unknown;
        try { details = await response.json(); }
        catch { throw new LoadError(INVALID_DETAILS, false); }
        if (!current()) return;
        if (!isMediaDetails(details) || details.path !== entry.path) throw new LoadError(INVALID_DETAILS, false);
        entry.request = null;
        request.cancelTimeout();
        entry.removed = false;
        entry.freshUntil = this.now() + FRESH_FOR;
        entry.refreshAt = entry.freshUntil;
        const previous = entry.snapshot.details;
        const currentDetails = previous && sameDetails(previous, details) ? previous : details;
        this.publish(entry, { details: currentDetails, error: "", loading: false });
        this.scheduleRefresh(entry);
      } catch (error) {
        fail(error instanceof LoadError ? error.message : CONNECTION_ERROR, !(error instanceof LoadError) || error.keepDetails);
      }
    })();
  }
}
