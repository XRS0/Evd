export type PersonalHistoryEntry = { path: string; title: string; currentTime: number; duration: number; lastWatchedAt: number; completed?: boolean };
export type PersonalSnapshot = { revision: number; history: PersonalHistoryEntry[]; watchLater: string[]; historyClearedAt: number };
export type PersonalOperation = {
  id: string;
  at: number;
  type: "progress" | "watched" | "later" | "clear_history" | "merge" | "forget";
  entry?: PersonalHistoryEntry;
  path?: string;
  completed?: boolean;
  enabled?: boolean;
  history?: PersonalHistoryEntry[];
  watchLater?: string[];
};
export type HistorySyncStatus = { state: "idle" | "syncing" | "synced" | "offline" | "error"; error?: string };
export type PersonalView = { history: PersonalHistoryEntry[]; watchLater: string[]; sync: HistorySyncStatus };

type StorageAccess = Pick<Storage, "getItem" | "setItem">;
type StoredPersonal = { version: 2; accountId: string; snapshot: PersonalSnapshot; pending: PersonalOperation[]; forgottenAt?: Record<string, number> };
type Options = {
  accountId: string;
  storage?: StorageAccess | null;
  fetch?: typeof fetch;
  online?: () => boolean;
  isCurrent?: () => boolean;
  now?: () => number;
  createID?: () => string;
};

const LEGACY_KEY = "evd_watch_history:edge-ui";
const HISTORY_LIMIT = 500;
const LIST_LIMIT = 500;
const QUEUE_LIMIT = 10000;
const BATCH_LIMIT = 500;
const emptySnapshot = (): PersonalSnapshot => ({ revision: 0, history: [], watchLater: [], historyClearedAt: 0 });
export const personalStorageKey = (accountId: string) => accountId ? `evd:personal:${encodeURIComponent(accountId)}` : "";

function historyEntries(value: unknown): PersonalHistoryEntry[] {
  if (!Array.isArray(value)) return [];
  const entries = new Map<string, PersonalHistoryEntry>();
  for (const item of value) {
    if (!item || typeof item.path !== "string" || !item.path || typeof item.title !== "string" || !Number.isFinite(item.currentTime) || item.currentTime < 0 || !Number.isFinite(item.duration) || item.duration < 0 || !Number.isFinite(item.lastWatchedAt) || item.lastWatchedAt < 0) continue;
    const entry: PersonalHistoryEntry = { path: item.path, title: item.title, currentTime: item.currentTime, duration: item.duration, lastWatchedAt: item.lastWatchedAt };
    if (typeof item.completed === "boolean") entry.completed = item.completed;
    if (!entries.has(entry.path) || entries.get(entry.path)!.lastWatchedAt < entry.lastWatchedAt) entries.set(entry.path, entry);
  }
  return [...entries.values()].sort((a, b) => b.lastWatchedAt - a.lastWatchedAt).slice(0, HISTORY_LIMIT);
}

function paths(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.filter((path): path is string => typeof path === "string" && Boolean(path)))].slice(0, LIST_LIMIT) : [];
}

// A status change or acknowledgement can leave every item identical. Preserve
// those identities, including when a different video moves to the top.
function reuseHistory(next: PersonalHistoryEntry[], previous: PersonalHistoryEntry[]) {
  if (next === previous) return previous;
  let byPath: Map<string, PersonalHistoryEntry> | undefined;
  let result: PersonalHistoryEntry[] | undefined;
  for (let i = 0; i < next.length; i++) {
    const entry = next[i];
    let old: PersonalHistoryEntry | undefined = previous[i];
    if (old?.path !== entry.path) {
      byPath ??= new Map(previous.map(item => [item.path, item]));
      old = byPath.get(entry.path);
    }
    const row = old && old.title === entry.title && old.currentTime === entry.currentTime
      && old.duration === entry.duration && old.lastWatchedAt === entry.lastWatchedAt
      && old.completed === entry.completed ? old : entry;
    if (row !== previous[i]) result ??= previous.slice(0, i);
    result?.push(row);
  }
  return result ?? (previous.length === next.length ? previous : previous.slice(0, next.length));
}

function reusePaths(next: string[], previous: string[]) {
  if (next === previous) return previous;
  return next.length === previous.length && next.every((path, i) => previous[i] === path) ? previous : next;
}

function parseSnapshot(value: unknown): PersonalSnapshot {
  if (!value || typeof value !== "object") throw new Error("Сервер вернул некорректные данные истории.");
  const snapshot = value as PersonalSnapshot;
  if (!Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0 || !Number.isFinite(snapshot.historyClearedAt) || snapshot.historyClearedAt < 0 || !Array.isArray(snapshot.history) || !Array.isArray(snapshot.watchLater)) throw new Error("Сервер вернул некорректные данные истории.");
  const history = historyEntries(snapshot.history);
  const watchLater = paths(snapshot.watchLater);
  if (history.length !== snapshot.history.length || watchLater.length !== snapshot.watchLater.length) throw new Error("Сервер вернул некорректные данные истории. Локальные изменения сохранены.");
  return { revision: snapshot.revision, history, watchLater, historyClearedAt: snapshot.historyClearedAt };
}

function validOperation(value: unknown): value is PersonalOperation {
  if (!value || typeof value !== "object") return false;
  const op = value as PersonalOperation;
  if (typeof op.id !== "string" || !op.id || !Number.isFinite(op.at) || op.at < 0) return false;
  if (op.type === "clear_history") return true;
  if (op.type === "forget") return typeof op.path === "string" && Boolean(op.path);
  if (op.type === "merge") return Array.isArray(op.history) && Array.isArray(op.watchLater);
  if (op.type === "later") return typeof op.path === "string" && Boolean(op.path) && typeof op.enabled === "boolean";
  if (op.type === "progress" || op.type === "watched") return historyEntries([op.entry]).length === 1 && (op.type !== "watched" || typeof op.completed === "boolean");
  return false;
}

// Rebase only unacknowledged edits, never the whole cached browser state. This is
// what lets a pull add another device's paths without undoing a local clear.
export function applyPersonalOperations(snapshot: PersonalSnapshot, operations: PersonalOperation[], rememberedForgets?: ReadonlyMap<string, number>): PersonalSnapshot {
  let history = snapshot.history;
  let watchLater = snapshot.watchLater;
  let historyClearedAt = snapshot.historyClearedAt;
  const forgottenAt = new Map(rememberedForgets);
  for (const op of operations) {
    if (op.type === "clear_history") {
      historyClearedAt = Math.max(historyClearedAt, op.at);
      history = history.filter(entry => entry.lastWatchedAt > historyClearedAt);
    } else if (op.type === "forget" && op.path) {
      forgottenAt.set(op.path, Math.max(forgottenAt.get(op.path) ?? 0, op.at));
      history = history.filter(entry => entry.path !== op.path);
      watchLater = watchLater.filter(path => path !== op.path);
    } else if (op.type === "later" && op.path && op.at > (forgottenAt.get(op.path) ?? 0)) {
      watchLater = op.enabled ? paths([...watchLater, op.path]) : watchLater.filter(path => path !== op.path);
    } else if (op.type === "merge") {
      const existing = new Map(history.map(entry => [entry.path, entry]));
      for (const entry of op.history ?? []) {
        if (entry.lastWatchedAt <= historyClearedAt || entry.lastWatchedAt <= (forgottenAt.get(entry.path) ?? 0)) continue;
        const previous = existing.get(entry.path);
        if (!previous) existing.set(entry.path, entry);
        else if (entry.lastWatchedAt > previous.lastWatchedAt) existing.set(entry.path, { ...entry, completed: previous.completed ?? entry.completed });
      }
      history = historyEntries([...existing.values()]);
      watchLater = paths([...watchLater, ...(op.watchLater ?? []).filter(path => !forgottenAt.has(path))]);
    } else if (op.entry && op.entry.lastWatchedAt > historyClearedAt && (op.type === "watched" ? op.at : Math.min(op.at, op.entry.lastWatchedAt)) > (forgottenAt.get(op.entry.path) ?? 0)) {
      const previous = history.find(entry => entry.path === op.entry!.path);
      const position = !previous || op.entry.lastWatchedAt >= previous.lastWatchedAt ? op.entry : previous;
      const completed = op.type === "watched" ? op.completed : op.entry.completed === true ? true : previous?.completed;
      const entry = { ...position, ...(completed === undefined ? {} : { completed }) };
      history = historyEntries([entry, ...history.filter(item => item.path !== entry.path)]);
    }
  }
  return { revision: snapshot.revision, history, watchLater, historyClearedAt };
}

// A replaced edit receives a new ID. An ID already sent over the wire is never
// reused for a different payload, including after a lost response or reload.
function compactPending(pending: PersonalOperation[], operation: PersonalOperation, protectedIDs: Set<string>) {
  const path = operation.entry?.path ?? operation.path;
  return [...pending.filter(previous => {
    if (protectedIDs.has(previous.id) || previous.type !== operation.type) return true;
    if (operation.type === "clear_history") return false;
    if (operation.type === "merge" || (previous.entry?.path ?? previous.path) !== path) return true;
    // Retain an actual end event when a subsequent position update omits it.
    return operation.type === "progress" && previous.entry?.completed === true && operation.entry?.completed !== true;
  }), operation];
}

export class PersonalSyncClient {
  private readonly options: Options;
  private readonly storage: StorageAccess | null;
  private readonly key: string;
  private snapshot = emptySnapshot();
  private pending: PersonalOperation[] = [];
  private forgottenAt = new Map<string, number>();
  private inFlightIDs = new Set<string>();
  private storageError = "";
  private migrationPending = false;
  private active = false;
  private controller: AbortController | null = null;
  private running: Promise<void> | null = null;
  private cancelScheduled: (() => void) | null = null;
  private listeners = new Set<() => void>();
  private view: PersonalView;

  constructor(options: Options) {
    this.options = options;
    this.key = personalStorageKey(options.accountId);
    try { this.storage = options.storage === undefined ? globalThis.localStorage : options.storage; }
    catch { this.storage = null; }
    if (this.key) this.load();
    this.view = { ...this.localView(), sync: { state: this.isOnline() ? "idle" : "offline" } };
  }

  readonly getSnapshot = () => this.view;
  readonly subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private isOnline = () => this.options.online?.() ?? (typeof navigator === "undefined" || navigator.onLine);
  private isCurrent = () => Boolean(this.options.accountId) && (this.options.isCurrent?.() ?? true);
  private localView = () => {
    const { history, watchLater } = this.pending.length
      ? applyPersonalOperations(this.snapshot, this.pending, this.forgottenAt)
      : this.snapshot;
    return { history, watchLater };
  };
  private publish(sync: HistorySyncStatus, dataChanged = false) {
    const previous = this.view;
    const next = dataChanged ? this.localView() : previous;
    const history = reuseHistory(next.history, previous.history);
    const watchLater = reusePaths(next.watchLater, previous.watchLater);
    if (history === previous.history && watchLater === previous.watchLater &&
      sync.state === previous.sync.state && sync.error === previous.sync.error) return;
    this.view = { history, watchLater, sync };
    for (const listener of this.listeners) listener();
  }
  private nextTime() {
    return Math.max(this.options.now?.() ?? Date.now(), this.snapshot.historyClearedAt + 1, (this.pending[this.pending.length - 1]?.at ?? 0) + 1);
  }
  private operation(type: PersonalOperation["type"], fields: Partial<PersonalOperation> = {}): PersonalOperation {
    const id = this.options.createID?.() ?? (globalThis.crypto.randomUUID?.() ?? Array.from(globalThis.crypto.getRandomValues(new Uint32Array(4)), value => value.toString(36)).join("-"));
    return { ...fields, id, at: this.nextTime(), type };
  }
  private load() {
    try {
      if (!this.storage) throw new Error("storage unavailable");
      const raw = this.storage.getItem(this.key);
      const value = raw ? JSON.parse(raw) : null;
      if (value?.version === 2 && value.accountId === this.options.accountId) {
        this.snapshot = parseSnapshot(value.snapshot);
        if (!Array.isArray(value.pending) || value.pending.length > QUEUE_LIMIT || !value.pending.every(validOperation)) throw new Error("invalid queue");
        this.pending = value.pending;
        if (value.forgottenAt && typeof value.forgottenAt === "object") {
          this.forgottenAt = new Map(Object.entries(value.forgottenAt).filter((record): record is [string, number] => Number.isFinite(record[1]) && Number(record[1]) >= 0).slice(0, QUEUE_LIMIT));
        }
        return;
      }
      const legacy = !raw && !this.storage.getItem(`${LEGACY_KEY}:migrated`) ? this.storage.getItem(LEGACY_KEY) : null;
      this.snapshot = { ...emptySnapshot(), history: historyEntries(value?.history ?? (legacy ? JSON.parse(legacy) : [])), watchLater: paths(value?.watchLater) };
      if (this.snapshot.history.length || this.snapshot.watchLater.length) this.pending = [this.operation("merge", { history: this.snapshot.history, watchLater: this.snapshot.watchLater })];
      this.migrationPending = Boolean(legacy);
    } catch {
      this.storageError = "Не удалось прочитать локальное хранилище. Новые изменения доступны в этом сеансе; сохранение после перезагрузки не гарантируется.";
    }
  }
  private persist() {
    if (!this.key || !this.isCurrent()) return;
    try {
      if (!this.storage) throw new Error("storage unavailable");
      const stored: StoredPersonal = { version: 2, accountId: this.options.accountId, snapshot: this.snapshot, pending: this.pending, forgottenAt: Object.fromEntries(this.forgottenAt) };
      this.storage.setItem(this.key, JSON.stringify(stored));
      if (this.migrationPending) {
        this.storage.setItem(`${LEGACY_KEY}:migrated`, this.key);
        this.migrationPending = false;
      }
      this.storageError = "";
    } catch {
      this.storageError = "Браузер не сохраняет историю на диск. Изменения доступны в этом сеансе; не закрывайте его до синхронизации.";
    }
  }
  start() {
    this.active = true;
    this.persist();
    if (this.storageError) this.publish({ state: "error", error: this.storageError });
  }
  stop() {
    this.active = false;
    this.controller?.abort();
    this.controller = null;
    this.running = null;
    this.inFlightIDs.clear();
    this.cancelScheduled?.();
    this.cancelScheduled = null;
  }
  offline() {
    this.controller?.abort();
    this.controller = null;
    this.running = null;
    this.inFlightIDs.clear();
    this.publish({ state: "offline", ...(this.storageError ? { error: this.storageError } : {}) });
  }
  private enqueue(operation: PersonalOperation) {
    if (!this.isCurrent()) return;
    const pending = compactPending(this.pending, operation, this.inFlightIDs);
    if (pending.length > QUEUE_LIMIT) {
      this.publish({ state: "error", error: "Очередь изменений заполнена. Подключитесь к сети и повторите действие после синхронизации; сохранённые изменения не удалены." });
      return;
    }
    this.pending = pending;
    if (operation.type === "forget" && operation.path && (this.forgottenAt.has(operation.path) || this.forgottenAt.size < QUEUE_LIMIT)) {
      this.forgottenAt.set(operation.path, Math.max(this.forgottenAt.get(operation.path) ?? 0, operation.at));
    }
    this.persist();
    this.publish(this.storageError ? { state: "error", error: this.storageError } : !this.isOnline() ? { state: "offline" } : this.view.sync.state === "error" ? this.view.sync : { state: this.running ? "syncing" : "idle" }, true);
    if (this.active && !this.cancelScheduled) {
      const timer = setTimeout(() => { this.cancelScheduled = null; void this.sync(); }, 1000);
      this.cancelScheduled = () => clearTimeout(timer);
    }
  }
  progress(entry: PersonalHistoryEntry) {
    const atEnd = entry.duration > 0 && entry.currentTime >= entry.duration - Math.min(10, entry.duration * 0.02);
    // Only an explicit watched operation can undo a completed flag remotely.
    const progress = { ...entry };
    delete progress.completed;
    if (entry.completed === true || atEnd) progress.completed = true;
    const operation = this.operation("progress", { entry: progress });
    this.enqueue(operation);
  }
  toggleLater(path: string) {
    const enabled = !this.view.watchLater.includes(path);
    if (enabled && this.view.watchLater.length >= LIST_LIMIT) {
      this.publish({ state: "error", error: "В списке «Смотреть позже» уже 500 видео. Удалите одно из них, прежде чем добавлять новое." });
      return;
    }
    this.enqueue(this.operation("later", { path, enabled }));
  }
  watched(video: { path: string; name: string }, completed: boolean) {
    const previous = this.view.history.find(entry => entry.path === video.path);
    const operation = this.operation("watched", { completed });
    operation.entry = { path: video.path, title: video.name, currentTime: previous?.currentTime ?? 0, duration: previous?.duration ?? 0, lastWatchedAt: operation.at, completed };
    this.enqueue(operation);
  }
  clearHistory() { this.enqueue(this.operation("clear_history")); }
  forget(path: string) { this.enqueue(this.operation("forget", { path })); }

  async sync(): Promise<void> {
    if (!this.active || !this.isCurrent()) return;
    if (!this.isOnline()) { this.offline(); return; }
    this.cancelScheduled?.();
    this.cancelScheduled = null;
    if (this.running) return this.running;
    const run = this.performSync();
    this.running = run;
    try { await run; }
    finally { if (this.running === run) this.running = null; }
  }
  private async performSync() {
    const controller = new AbortController();
    this.controller = controller;
    const current = () => this.active && this.isCurrent() && !controller.signal.aborted;
    const request = (input: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      if (input === "/api/personal") headers.set("X-EVD-Account-ID", this.options.accountId);
      return (this.options.fetch ?? globalThis.fetch)(input, { ...init, headers, credentials: "include", cache: "no-store", signal: controller.signal });
    };
    this.publish({ state: "syncing" });
    try {
      // Cookies can change in another tab before React sees an account change.
      // Never submit this browser queue using a different authenticated identity.
      const identityResponse = await request("/api/auth/me");
      if (!current()) return;
      if (!identityResponse.ok) throw new Error("Войдите в свою учётную запись, чтобы синхронизировать историю.");
      const identity = await identityResponse.json();
      if (!current()) return;
      if (identity?.user?.id !== this.options.accountId) throw new Error("Учётная запись изменилась. Обновите страницу перед синхронизацией; локальная история сохранена отдельно.");
      let pull = true;
      while (current() && (pull || this.pending.length)) {
        pull = false;
        const batch = this.pending.slice(0, BATCH_LIMIT);
        this.inFlightIDs = new Set(batch.map(operation => operation.id));
        const response = await request("/api/personal", batch.length ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ operations: batch }) } : {});
        if (!current()) return;
        if (!response.ok) throw new Error(response.status === 401 ? "Сеанс завершён. Войдите снова; локальные изменения сохранены." : response.status === 403 ? "Учётная запись изменилась. Обновите страницу; локальные изменения сохранены отдельно." : `Не удалось синхронизировать историю (HTTP ${response.status}). Повторите попытку.`);
        const remote = parseSnapshot(await response.json());
        if (!current()) return;
        if (remote.revision < this.snapshot.revision) throw new Error("Сервер вернул устаревшую историю. Локальные изменения сохранены; повторите попытку.");
        // Never skip an acknowledgement, migration or recovery from a failed
        // write. Compare the validated payload too, not just its revision.
        if (!batch.length && remote.revision === this.snapshot.revision &&
          remote.historyClearedAt === this.snapshot.historyClearedAt &&
          reuseHistory(remote.history, this.snapshot.history) === this.snapshot.history &&
          reusePaths(remote.watchLater, this.snapshot.watchLater) === this.snapshot.watchLater) {
          if (this.storageError || this.migrationPending) this.persist();
          continue;
        }
        this.snapshot = remote;
        this.pending = this.pending.filter(operation => !this.inFlightIDs.has(operation.id));
        this.inFlightIDs.clear();
        this.persist();
        this.publish({ state: "syncing" }, true);
      }
      if (current()) this.publish(this.storageError ? { state: "error", error: this.storageError } : { state: "synced" });
    } catch (error) {
      if (current()) this.publish(!this.isOnline() ? { state: "offline" } : { state: "error", error: error instanceof Error ? error.message : "Не удалось связаться с сервером. Локальные изменения сохранены; повторите попытку." });
    } finally {
      if (this.controller === controller) {
        this.inFlightIDs.clear();
        this.controller = null;
      }
    }
  }
}
