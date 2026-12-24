import { importError, type YouTubeRequest } from "../lib/youtube";
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useAuth } from "./AuthContext";
import { prepareVideoSource, type MediaSelection, type PreparationStatus } from "../lib/prepareVideoSource";
import { PersonalSyncClient, personalStorageKey, type HistorySyncStatus } from "../lib/personalSync";
import { createForegroundPoller, hasNewlyCompletedTorrent, isForeground, observeForeground, torrentRefreshInterval } from "../lib/foregroundPolling";
import { invalidateMediaDetails, reconcileMediaDetailsSources, setMediaDetailsAccount } from "../lib/media";
import { fileProgress } from "../lib/torrentQueue";
import { torrentSnapshot, videoSnapshot, type TorrentFile, type TorrentItem, type TorrentListWire, type VideoItem, type VideoWire } from "../lib/listSnapshots";

export type { TorrentFile, TorrentItem, VideoItem } from "../lib/listSnapshots";

type Theme = "light" | "dark";
function storedValue(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}

type TransmissionStatus = "online" | "offline" | "error";

type Toast = { id: string; type: "success" | "error" | "info"; message: string };
export type HistoryEntry = { path: string; title: string; currentTime: number; duration: number; lastWatchedAt: number; completed?: boolean };
export type YouTubeDownloadJob = {
  id: string;
  status: "queued" | "downloading" | "processing" | "complete" | "failed";
  progress: number;
  filePath?: string;
  error?: string;
};

type RemoteStart = { id: string; position: number; audioIndex?: number };
type ActiveVideo = VideoItem & { remoteId?: string; remotePosition?: number; url?: string; torrentId?: number; torrentFileIndex?: number };

interface AppContextType {
  theme: Theme;
  setTheme: (theme: Theme) => void;
  toasts: Toast[];
  addToast: (toast: Omit<Toast, "id">) => void;
  removeToast: (id: string) => void;
  activeVideo: ActiveVideo | null;
  setActiveVideo: (video: ActiveVideo | null) => void;
  playbackKind: "idle" | "direct" | "vod" | "live";
  playVideo: (video: VideoItem, torrentMatch?: { torrentId: number; file: TorrentFile }, remote?: RemoteStart) => Promise<void>;
  updateWatchHistory: (entry: HistoryEntry) => void;
  videos: VideoItem[];
  isLibraryLoading: boolean;
  refreshVideos: () => Promise<void>;
}

interface PlaybackContextType {
  playbackUrl: string;
  playbackPreparation: PreparationStatus | null;
  playbackSelection: MediaSelection;
  setPlaybackSelection: (selection: MediaSelection) => void;
  playerState: "idle" | "connecting" | "buffering" | "ready" | "playing" | "error";
  playerError: string;
  playOriginalVideo: (video: VideoItem) => void;
  setPlayerState: (state: PlaybackContextType["playerState"]) => void;
  setPlayerError: (message: string) => void;
}

interface TransfersContextType {
  isUploading: boolean;
  uploadProgress: number;
  uploadMessage: string;
  uploadVideo: (file: File) => Promise<void>;
  youtubeDownloadJob: YouTubeDownloadJob | null;
  startYouTubeDownload: (input: YouTubeRequest) => Promise<boolean>;
  clearYouTubeDownload: () => void;
  deleteVideo: (path: string) => Promise<boolean>;
}

interface TorrentsContextType {
  transmissionStatus: TransmissionStatus;
  transmissionError: string;
  torrents: TorrentItem[];
  isTorrentLoading: boolean;
  isTorrentUploading: boolean;
  torrentMessage: string;
  refreshTorrents: () => Promise<void>;
  uploadTorrent: (file: File, displayName?: string) => Promise<boolean>;
  toggleTorrentTransfer: (torrent: TorrentItem) => Promise<boolean>;
  removeTorrent: (torrentId: number) => Promise<boolean>;
  selectTorrentFiles: (torrentId: number, fileIndexes: number[]) => Promise<boolean>;
  enableTorrentStreaming: (torrentId: number) => Promise<void>;
  reportTorrentFocus: (payload: { torrentId: number; fileIndex: number; currentTime: number; duration: number }) => Promise<void>;
}

interface HistoryContextType {
  watchHistory: HistoryEntry[];
  watchLater: string[];
  toggleWatchLater: (path: string) => void;
  markWatched: (video: VideoItem, completed: boolean) => void;
  clearWatchHistory: () => void;
}

interface SyncContextType {
  historySync: HistorySyncStatus;
  retryHistorySync: () => void;
}

// Only subscribe each screen to the data it displays. Polling, transfers and
// history sync can all update while a different screen is playing video.
function requiredContext<Value>(name: string) {
  const context = createContext<Value | undefined>(undefined);
  context.displayName = name;
  function useValue() {
    const value = useContext(context);
    if (value === undefined) throw new Error(name + " must be used within AppProvider");
    return value;
  }
  return [context.Provider, useValue] as const;
}

const [AppContext, useAppContext] = requiredContext<AppContextType>("App");
const [PlaybackContext, usePlayback] = requiredContext<PlaybackContextType>("Playback");
const [TransfersContext, useVideoTransfers] = requiredContext<TransfersContextType>("Transfers");
const [TorrentsContext, useTorrents] = requiredContext<TorrentsContextType>("Torrents");
const [HistoryContext, useWatchHistory] = requiredContext<HistoryContextType>("History");
const [SyncContext, useHistorySync] = requiredContext<SyncContextType>("Sync");
export { useAppContext, usePlayback, useVideoTransfers, useTorrents, useWatchHistory, useHistorySync };

const VIDEO_EXTS = ["mp4", "mkv", "avi", "mov"];
const YOUTUBE_JOB_KEY = "evd_youtube_download_job:edge-ui";

type YouTubeDownloadWire = Partial<YouTubeDownloadJob>;
const YOUTUBE_DOWNLOAD_STATUSES: YouTubeDownloadJob["status"][] = ["queued", "downloading", "processing", "complete", "failed"];

async function readJsonSafe<T>(res: Response): Promise<T | null> {
  try {
    // Same-origin EVD backend owns these response contracts.
    return await res.json() as unknown as T;
  } catch {
    return null;
  }
}
async function readErrorMessage(res: Response) { try { return (await res.text()).trim() || "Не удалось выполнить запрос"; } catch { return "Не удалось выполнить запрос"; } }
const formatPath = (value = "") => value.replace(/\\/g, "/");
const ext = (path = "") => path.toLowerCase().split(".").pop() || "";

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}
function normalizeYouTubeDownload(value: YouTubeDownloadWire | null): YouTubeDownloadJob | null {
  const status = value?.status;
  if (!value?.id || typeof status !== "string" || !YOUTUBE_DOWNLOAD_STATUSES.includes(status as YouTubeDownloadJob["status"])) return null;
  const progress = typeof value.progress === "number" && Number.isFinite(value.progress) ? value.progress : 0;
  return {
    id: value.id,
    status: status as YouTubeDownloadJob["status"],
    progress: Math.max(0, Math.min(100, Math.round(progress))),
    filePath: value.filePath,
    error: value.error,
  };
}

export function AppProvider({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  const [theme, setTheme] = useState<Theme>(() => storedValue("evd-theme") === "light" ? "light" : "dark");
  const [transmissionStatus, setTransmissionStatus] = useState<TransmissionStatus>("offline");
  const [transmissionError, setTransmissionError] = useState("");
  const [activeVideo, setActiveVideo] = useState<ActiveVideo | null>(null);
  const [playbackUrl, setPlaybackUrl] = useState("");
  const [playbackKind, setPlaybackKind] = useState<AppContextType["playbackKind"]>("idle");
  const [playbackPreparation, setPlaybackPreparation] = useState<PreparationStatus | null>(null);
  const [playbackSelection, setPlaybackSelectionState] = useState<MediaSelection>({});
  const [playerState, setPlayerState] = useState<PlaybackContextType["playerState"]>("idle");
  const [playerError, setPlayerError] = useState("");
  const [videos, setVideos] = useState<VideoItem[]>([]);
  const [torrents, setTorrents] = useState<TorrentItem[]>([]);
  const [isLibraryLoading, setIsLibraryLoading] = useState(true);
  const [isTorrentLoading, setIsTorrentLoading] = useState(true);
  const [isUploading, setIsUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadMessage, setUploadMessage] = useState("");
  const [isTorrentUploading, setIsTorrentUploading] = useState(false);
  const [torrentMessage, setTorrentMessage] = useState("");
  const [youtubeDownloadJob, setYouTubeDownloadJob] = useState<YouTubeDownloadJob | null>(null);
  const [youtubeJobID, setYouTubeJobID] = useState(() => storedValue(YOUTUBE_JOB_KEY) || "");
  const [toasts, setToasts] = useState<Toast[]>([]);
  const accountId = user?.id ?? "";
  const accountRef = useRef(accountId);
  accountRef.current = accountId;
  const listAccountKey = accountId || (user ? `username:${user.username}` : "");
  const listAccountRef = useRef(listAccountKey);
  listAccountRef.current = listAccountKey;
  const videoSnapshotRef = useRef<VideoItem[]>([]);
  const torrentSnapshotRef = useRef<TorrentItem[]>([]);
  const personalKey = personalStorageKey(accountId);
  const personalClient = useMemo(() => new PersonalSyncClient({ accountId, isCurrent: () => accountRef.current === accountId }), [accountId]);
  const personalState = useSyncExternalStore(personalClient.subscribe, personalClient.getSnapshot);
  const watchHistory = personalState.history;
  const watchLater = personalState.watchLater;
  const historySync: HistorySyncStatus = user && !accountId ? { state: "error", error: "Сервер не вернул идентификатор учётной записи. Обновите страницу для безопасного сохранения истории." } : personalState.sync;
  const retryHistorySync = useCallback(() => { void personalClient.sync(); }, [personalClient]);
  const preparationRef = useRef<AbortController | null>(null);
  const cancelPreparation = useCallback(() => {
    preparationRef.current?.abort();
  }, []);

  useEffect(() => {
    setMediaDetailsAccount(accountId);
  }, [accountId]);

  useEffect(() => {
    cancelPreparation();
    setActiveVideo(null);
    setPlaybackUrl("");
    setPlaybackKind("idle");
    setPlaybackPreparation(null);
    setPlaybackSelectionState({});
    setPlayerState("idle");
    setPlayerError("");
    return cancelPreparation;
  }, [personalKey, cancelPreparation]);

  useEffect(() => {
    if (playerState !== "ready" && playerState !== "playing") return;
    setPlaybackPreparation(previous => previous?.phase === "loading" ? { ...previous, phase: "ready", progress: 100 } : previous);
  }, [playerState]);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
    document.documentElement.setAttribute("data-theme", theme);
    try { localStorage.setItem("evd-theme", theme); } catch { /* The theme is still applied to this tab. */ }
  }, [theme]);
  useEffect(() => {
    personalClient.start();
    if (!accountId) return () => personalClient.stop();
    const syncWhenVisible = () => {
      if (document.visibilityState === "visible") void personalClient.sync();
    };
    const sync = () => { void personalClient.sync(); };
    const offline = () => personalClient.offline();
    window.addEventListener("focus", syncWhenVisible);
    window.addEventListener("online", sync);
    window.addEventListener("offline", offline);
    document.addEventListener("visibilitychange", syncWhenVisible);
    const interval = window.setInterval(syncWhenVisible, 30_000);
    sync();
    return () => {
      personalClient.stop();
      window.removeEventListener("focus", syncWhenVisible);
      window.removeEventListener("online", sync);
      window.removeEventListener("offline", offline);
      document.removeEventListener("visibilitychange", syncWhenVisible);
      window.clearInterval(interval);
    };
  }, [accountId, personalClient]);

  const addToast = useCallback((toast: Omit<Toast, "id">) => {
    const id = Math.random().toString(36).slice(2);
    setToasts((prev) => [...prev, { ...toast, id }]);
    window.setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), 3200);
  }, []);
  const removeToast = useCallback((id: string) => setToasts((prev) => prev.filter((t) => t.id !== id)), []);

  const authedFetch = useCallback(async (input: RequestInfo | URL, init: RequestInit = {}) => fetch(input, { credentials: "include", ...init }), []);

  const listPollers = useMemo(() => {
    const isCurrent = () => Boolean(listAccountKey) && listAccountRef.current === listAccountKey;
    const videos = createForegroundPoller({
      isCurrent,
      isForeground,
      interval: () => 30_000,
      request: async signal => {
        try {
          const previous = videoSnapshotRef.current;
          const res = await authedFetch("/api/videos", { signal });
          if (!res.ok) throw new Error(await readErrorMessage(res));
          const data = await readJsonSafe<VideoWire[]>(res);
          if (!Array.isArray(data)) throw new Error("Сервер вернул некорректный список видео");
          if (!isCurrent() || signal.aborted) return;
          if (previous !== videoSnapshotRef.current) return;
          const snapshot = videoSnapshot(data, previous);
          if (snapshot === previous) return;
          videoSnapshotRef.current = snapshot;
          reconcileMediaDetailsSources(accountId, snapshot);
          setVideos(snapshot);
        } catch (error: unknown) {
          if (!isCurrent() || signal.aborted) return;
          addToast({ type: "error", message: errorMessage(error, "Не удалось загрузить библиотеку") });
        } finally {
          if (isCurrent() && !signal.aborted) setIsLibraryLoading(false);
        }
      },
    });
    const torrents = createForegroundPoller({
      isCurrent,
      isForeground,
      interval: () => torrentRefreshInterval(torrentSnapshotRef.current),
      request: async signal => {
        try {
          const previous = torrentSnapshotRef.current;
          const res = await authedFetch("/api/torrents", { signal });
          if (!res.ok) throw new Error(await readErrorMessage(res));
          const data = await readJsonSafe<TorrentListWire>(res);
          if (!data) throw new Error("Сервер вернул некорректный список торрентов");
          const enabled = Boolean(data.enabled ?? data.Enabled);
          const apiError = data.error ?? data.Error ?? "";
          const items = data.items ?? data.Items ?? [];
          if (!Array.isArray(items)) throw new Error("Сервер вернул некорректный список торрентов");
          if (!isCurrent() || signal.aborted) return;
          setTransmissionStatus(enabled && !apiError ? "online" : enabled ? "error" : "offline");
          setTransmissionError(apiError);
          if (!apiError) {
            if (previous !== torrentSnapshotRef.current) return;
            const snapshot = torrentSnapshot(items, previous);
            if (snapshot === previous) return;
            const completedDownload = hasNewlyCompletedTorrent(previous, snapshot);
            torrentSnapshotRef.current = snapshot;
            setTorrents(snapshot);
            if (completedDownload) void videos.refresh();
          }
        } catch (error: unknown) {
          if (!isCurrent() || signal.aborted) return;
          setTransmissionStatus("error");
          setTransmissionError(errorMessage(error, "Transmission недоступен"));
        } finally {
          if (isCurrent() && !signal.aborted) setIsTorrentLoading(false);
        }
      },
    });
    return { videos, torrents };
  }, [accountId, addToast, authedFetch, listAccountKey]);

  const refreshVideos = useCallback(() => listPollers.videos.refresh(), [listPollers]);
  const refreshTorrents = useCallback(() => listPollers.torrents.refresh(), [listPollers]);

  useEffect(() => {
    videoSnapshotRef.current = [];
    torrentSnapshotRef.current = [];
    setVideos(videoSnapshotRef.current);
    setTorrents(torrentSnapshotRef.current);
    setTransmissionStatus("offline");
    setTransmissionError("");
    setIsLibraryLoading(Boolean(listAccountKey));
    setIsTorrentLoading(Boolean(listAccountKey));
    if (!listAccountKey) return;
    return observeForeground(listPollers.videos, listPollers.torrents);
  }, [listAccountKey, listPollers]);

  const uploadVideo = useCallback(async (file: File) => {
    if (!file.size) { addToast({ type: "error", message: "Выберите непустой видеофайл" }); return; }
    if (!VIDEO_EXTS.includes(ext(file.name))) { addToast({ type: "error", message: "Этот формат видео не поддерживается" }); return; }
    setIsUploading(true); setUploadProgress(0); setUploadMessage("Загрузка…");
    const chunkSize = 10 * 1024 * 1024;
    const totalChunks = Math.ceil(file.size / chunkSize);
    try {
      for (let i = 0; i < totalChunks; i++) {
        const formData = new FormData();
        formData.append("chunk", file.slice(i * chunkSize, Math.min((i + 1) * chunkSize, file.size)));
        formData.append("fileName", file.name); formData.append("chunkIndex", String(i)); formData.append("totalChunks", String(totalChunks));
        const res = await authedFetch("/api/upload", { method: "POST", body: formData });
        if (!res.ok) throw new Error(await readErrorMessage(res));
        setUploadProgress(Math.round(((i + 1) / totalChunks) * 100));
      }
      setUploadMessage("Загрузка завершена"); addToast({ type: "success", message: "Видео добавлено в библиотеку" }); await refreshVideos();
    } catch (error: unknown) { setUploadMessage("Не удалось загрузить видео"); addToast({ type: "error", message: errorMessage(error, "Не удалось загрузить видео") }); }
    finally { setIsUploading(false); }
  }, [addToast, authedFetch, refreshVideos]);

  const startYouTubeDownload = useCallback(async (input: YouTubeRequest) => {
    try {
      const res = await authedFetch("/api/youtube-downloads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });
      if (!res.ok) throw new Error(await importError(res));
      const job = normalizeYouTubeDownload(await readJsonSafe<YouTubeDownloadWire>(res));
      if (accountRef.current !== accountId) return false;
      if (!job) throw new Error("Сервер вернул некорректные данные о загрузке с YouTube");
      setYouTubeDownloadJob(job);
      setYouTubeJobID(job.id);
      try { localStorage.setItem(YOUTUBE_JOB_KEY, job.id); } catch { /* Continue tracking in memory. */ }
      return true;
    } catch (error: unknown) {
      if (accountRef.current === accountId) addToast({ type: "error", message: errorMessage(error, "Не удалось запустить загрузку с YouTube") });
      return false;
    }
  }, [accountId, addToast, authedFetch]);

  const clearYouTubeDownload = useCallback(() => setYouTubeDownloadJob(null), []);

  useEffect(() => {
    if (!accountId || !youtubeJobID) return;
    let delay = 1000;
    const isCurrent = () => accountRef.current === accountId;
    const poller = createForegroundPoller({
      isCurrent,
      isForeground,
      waitForForeground: true,
      interval: () => delay,
      request: async signal => {
        try {
          const res = await authedFetch(`/api/youtube-downloads/${encodeURIComponent(youtubeJobID)}`, { signal });
          if (!res.ok && res.status !== 404) throw new Error(await readErrorMessage(res));
          const job: YouTubeDownloadJob | null = res.status === 404
            ? { id: youtubeJobID, status: "failed", progress: 0, error: "Сервер не нашёл загрузку. Проверьте библиотеку перед повторной попыткой." }
            : normalizeYouTubeDownload(await readJsonSafe<YouTubeDownloadWire>(res));
          if (!isCurrent() || signal.aborted) return;
          if (!job || job.id !== youtubeJobID) throw new Error("Некорректный статус загрузки с YouTube.");
          delay = 1000;
          setYouTubeDownloadJob(previous =>
            previous?.id === job.id && previous.status === job.status && previous.progress === job.progress
              && previous.filePath === job.filePath && previous.error === job.error ? previous : job);
          if (job.status !== "complete" && job.status !== "failed") return;

          poller.stop();
          setYouTubeJobID("");
          if (job.status === "complete") {
            addToast({ type: "success", message: "Видео с YouTube добавлено в библиотеку" });
            void refreshVideos();
          } else {
            addToast({ type: "error", message: job.error || "Не удалось загрузить видео с YouTube" });
            if (res.status === 404) void refreshVideos();
          }
          if (localStorage.getItem(YOUTUBE_JOB_KEY) === youtubeJobID) localStorage.removeItem(YOUTUBE_JOB_KEY);
        } catch {
          delay = Math.min(delay * 2, 30_000);
        }
      },
    });
    return observeForeground(poller);
  }, [accountId, addToast, authedFetch, refreshVideos, youtubeJobID]);

  const deleteVideo = useCallback(async (path: string) => {
    try {
      const torrentResponse = await authedFetch("/api/torrents", { cache: "no-store" });
      if (!torrentResponse.ok) throw new Error(await readErrorMessage(torrentResponse));
      const snapshot = await readJsonSafe<TorrentListWire>(torrentResponse);
      if (!snapshot) throw new Error("Не удалось проверить связанные раздачи. Файл не удалён.");
      const rpcError = snapshot.error ?? snapshot.Error;
      if (rpcError) throw new Error(`Не удалось проверить связанные раздачи. Файл не удалён. ${rpcError}`);
      const related = torrentSnapshot(snapshot.items ?? snapshot.Items ?? [])
        .filter(torrent => torrent.files.some(file => formatPath(file.path) === formatPath(path)));
      const active = related.filter(torrent => !["stopped", "paused"].includes(torrent.status.toLowerCase()));
      // Stopping a completed seed closes Transmission's file cache before unlink.
      // Do not interrupt another wanted file that is still downloading.
      if (active.some(torrent => torrent.files.some(file => file.wanted && file.bytesCompleted < file.size))) {
        throw new Error("Файл связан с незавершённой раздачей. Сначала остановите её в разделе «Торренты». Файл не удалён.");
      }
      for (const torrent of active) {
        const stopped = await authedFetch(`/api/torrent/stop/${torrent.id}`, { method: "POST" });
        if (!stopped.ok) throw new Error(`Не удалось остановить связанную раздачу. Файл не удалён. ${await readErrorMessage(stopped)}`);
      }
      const res = await authedFetch(`/api/videos/${encodeURIComponent(path)}`, { method: "DELETE" });
      if (!res.ok) throw new Error(await readErrorMessage(res));
      if (listAccountRef.current !== listAccountKey) return true;
      invalidateMediaDetails(accountId, path);
      videoSnapshotRef.current = videoSnapshotRef.current.filter(v => formatPath(v.path) !== formatPath(path));
      setVideos(videoSnapshotRef.current);
      personalClient.forget(path);
      if (activeVideo?.path === path) { cancelPreparation(); setActiveVideo(null); setPlaybackUrl(""); setPlaybackKind("idle"); setPlaybackPreparation(null); setPlayerState("idle"); }
      addToast({ type: "success", message: "Видео удалено" });
      void refreshTorrents();
      void refreshVideos();
      return true;
    } catch (error: unknown) { addToast({ type: "error", message: errorMessage(error, "Не удалось удалить видео") }); return false; }
  }, [accountId, activeVideo?.path, addToast, authedFetch, cancelPreparation, listAccountKey, personalClient, refreshTorrents, refreshVideos]);

  const prepareSelection = useCallback((video: ActiveVideo, selection: MediaSelection, retainedSource = "") => {
    cancelPreparation();
    const controller = new AbortController();
    preparationRef.current = controller;
    const { signal } = controller;
    if (!retainedSource) {
      setPlaybackUrl("");
      setPlayerState("connecting");
      setPlaybackKind("vod");
    }
    setPlaybackPreparation(null);
    setPlayerError("");
    void prepareVideoSource(video.path, signal, setPlaybackPreparation, selection).then(source => {
      if (signal.aborted) return;
      setPlaybackKind(source.kind);
      if (retainedSource && source.url !== retainedSource) setPlayerState("connecting");
      if (retainedSource && source.url === retainedSource) setPlaybackPreparation(previous => previous ? { ...previous, phase: "ready", progress: 100 } : previous);
      setPlaybackUrl(source.url);
    }).catch(error => {
      if (signal.aborted) return;
      if (!retainedSource) {
        setPlayerError(errorMessage(error, "Не удалось подготовить видео"));
        setPlayerState("error");
      }
    });
  }, [cancelPreparation]);

  const setPlaybackSelection = useCallback((selection: MediaSelection) => {
    setPlaybackSelectionState(selection);
    if (!activeVideo || playbackKind === "live") return;
    try { localStorage.setItem(`${personalKey}:selection:${activeVideo.path}`, JSON.stringify(selection)); } catch { /* Selection remains usable without storage. */ }
    prepareSelection(activeVideo, selection, playerState !== "error" ? playbackUrl : "");
  }, [activeVideo, playbackKind, playbackUrl, playerState, personalKey, prepareSelection]);

  const playVideo = useCallback(async (video: VideoItem, torrentMatch?: { torrentId: number; file: TorrentFile }, remote?: RemoteStart) => {
    const nextVideo = remote ? { ...video, remoteId: remote.id, remotePosition: remote.position } : torrentMatch ? { ...video, torrentId: torrentMatch.torrentId, torrentFileIndex: torrentMatch.file.index } : video;
    const follow = !!torrentMatch && fileProgress(torrentMatch.file) < 100;
    let selection: MediaSelection = {};
    try {
      const saved = JSON.parse(localStorage.getItem(`${personalKey}:selection:${video.path}`) || "{}");
      if (saved && typeof saved === "object") {
        if (Number.isInteger(saved.audioIndex) && saved.audioIndex >= 0) selection.audioIndex = saved.audioIndex;
        if (Number.isInteger(saved.subtitleIndex) && saved.subtitleIndex >= 0) selection.subtitleIndex = saved.subtitleIndex;
      }
    } catch { /* Default tracks are valid when preferences are unavailable. */ }
    if (remote?.audioIndex !== undefined) selection.audioIndex = remote.audioIndex;
    setPlaybackSelectionState(selection);
    setActiveVideo(nextVideo);
    if (follow) {
      cancelPreparation();
      setPlaybackPreparation(null);
      setPlayerError("");
      setPlayerState("connecting");
      setPlaybackKind("live");
      setPlaybackUrl(`/api/play/${encodeURIComponent(video.path)}?follow=1&t=${Date.now()}`);
      return;
    }
    prepareSelection(nextVideo, selection);
  }, [cancelPreparation, personalKey, prepareSelection]);

  const playOriginalVideo = useCallback((video: VideoItem) => {
    // Abort only this client's preparation polling. The server keeps producing
    // the browser-compatible copy for future playback and other viewers.
    cancelPreparation();
    setActiveVideo(video);
    setPlaybackPreparation(null);
    setPlaybackSelectionState({});
    setPlayerError("");
    setPlayerState("connecting");
    setPlaybackKind("direct");
    setPlaybackUrl(`/api/stream/${encodeURIComponent(video.path)}`);
  }, [cancelPreparation]);

  const updateWatchHistory = useCallback((entry: HistoryEntry) => personalClient.progress(entry), [personalClient]);
  const toggleWatchLater = useCallback((path: string) => personalClient.toggleLater(path), [personalClient]);
  const markWatched = useCallback((video: VideoItem, completed: boolean) => personalClient.watched(video, completed), [personalClient]);
  const clearWatchHistory = useCallback(() => personalClient.clearHistory(), [personalClient]);

  const uploadTorrent = useCallback(async (file: File, displayName = "") => {
    if (!file.name.toLowerCase().endsWith(".torrent")) { addToast({ type: "error", message: "Выберите файл .torrent" }); return false; }
    setIsTorrentUploading(true); setTorrentMessage("Добавление торрента…");
    try {
      const formData = new FormData(); formData.append("torrent", file); if (displayName.trim()) formData.append("displayName", displayName.trim());
      const res = await authedFetch("/api/torrent/upload", { method: "POST", body: formData });
      if (!res.ok) throw new Error(await readErrorMessage(res));
      setTorrentMessage("Торрент добавлен"); addToast({ type: "success", message: "Торрент добавлен. Выберите файлы для загрузки." }); await refreshTorrents(); return true;
    } catch (error: unknown) { const message = errorMessage(error, "Не удалось добавить торрент"); setTorrentMessage(message); addToast({ type: "error", message }); return false; }
    finally { setIsTorrentUploading(false); }
  }, [addToast, authedFetch, refreshTorrents]);

  const toggleTorrentTransfer = useCallback(async (torrent: TorrentItem) => {
    const stopped = ["stopped", "paused"].includes(torrent.status.toLowerCase());
    const action = stopped ? "start" : "stop";
    try {
      const res = await authedFetch(`/api/torrent/${action}/${torrent.id}`, { method: "POST" });
      if (!res.ok) throw new Error(await readErrorMessage(res));
      await refreshTorrents();
      return true;
    } catch (error: unknown) {
      addToast({ type: "error", message: errorMessage(error, "Не удалось изменить состояние торрента") });
      return false;
    }
  }, [addToast, authedFetch, refreshTorrents]);

  const removeTorrent = useCallback(async (torrentId: number) => {
    try {
      const res = await authedFetch(`/api/torrents/${torrentId}`, { method: "DELETE" });
      if (!res.ok) throw new Error(await readErrorMessage(res));
      if (listAccountRef.current !== listAccountKey) return true;
      torrentSnapshotRef.current = torrentSnapshotRef.current.filter(torrent => torrent.id !== torrentId);
      setTorrents(torrentSnapshotRef.current);
      setActiveVideo(previous => {
        if (previous?.torrentId !== torrentId) return previous;
        const { torrentId: _torrentId, torrentFileIndex: _fileIndex, ...video } = previous;
        return video;
      });
      addToast({ type: "success", message: "Торрент удалён из очереди. Скачанные файлы сохранены." });
      await refreshTorrents();
      return true;
    } catch (error: unknown) {
      addToast({ type: "error", message: errorMessage(error, "Не удалось удалить торрент. Попробуйте ещё раз.") });
      return false;
    }
  }, [addToast, authedFetch, listAccountKey, refreshTorrents]);

  const selectTorrentFiles = useCallback(async (torrentId: number, fileIndexes: number[]) => {
    if (!fileIndexes.length) return false;
    const post = (url: string, payload: object) => authedFetch(url, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
    });
    try {
      let res = await post("/api/torrent/select-files", { torrentId, fileIndexes });
      // A legacy server can replace the selection with one file only. Never
      // split a batch into separate requests or repeat an ambiguous failure.
      if ([404, 405].includes(res.status)) {
        if (fileIndexes.length !== 1) throw new Error("Сервер пока не поддерживает выбор нескольких файлов. Выберите один файл или обновите сервер.");
        res = await post("/api/torrent/select", { torrentId, fileIndex: fileIndexes[0] });
      }
      if (!res.ok) throw new Error(await readErrorMessage(res));
      await refreshTorrents();
      return true;
    } catch (error: unknown) {
      // Transmission may have accepted the selection before start failed.
      void refreshTorrents();
      addToast({ type: "error", message: errorMessage(error, "Не удалось выбрать файлы торрента") });
      return false;
    }
  }, [addToast, authedFetch, refreshTorrents]);

  const enableTorrentStreaming = useCallback(async (torrentId: number) => { const res = await authedFetch(`/api/torrent/stream/${torrentId}`, { method: "POST" }); if (!res.ok) throw new Error(await readErrorMessage(res)); }, [authedFetch]);
  const reportTorrentFocus = useCallback(async (payload: { torrentId: number; fileIndex: number; currentTime: number; duration: number }) => { await authedFetch("/api/torrent/focus", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) }); }, [authedFetch]);

  const appValue = useMemo(() => ({
    theme, setTheme, toasts, addToast, removeToast, activeVideo, setActiveVideo, playbackKind,
    playVideo, updateWatchHistory, videos, isLibraryLoading, refreshVideos,
  }), [
    theme, setTheme, toasts, addToast, removeToast, activeVideo, setActiveVideo, playbackKind,
    playVideo, updateWatchHistory, videos, isLibraryLoading, refreshVideos,
  ]);

  const playbackValue = useMemo(() => ({
    playbackUrl, playbackPreparation, playbackSelection, setPlaybackSelection, playerState, playerError,
    playOriginalVideo, setPlayerState, setPlayerError,
  }), [
    playbackUrl, playbackPreparation, playbackSelection, setPlaybackSelection, playerState, playerError,
    playOriginalVideo, setPlayerState, setPlayerError,
  ]);

  const transfersValue = useMemo(() => ({
    isUploading, uploadProgress, uploadMessage, uploadVideo, youtubeDownloadJob, startYouTubeDownload,
    clearYouTubeDownload, deleteVideo,
  }), [
    isUploading, uploadProgress, uploadMessage, uploadVideo, youtubeDownloadJob, startYouTubeDownload,
    clearYouTubeDownload, deleteVideo,
  ]);

  const torrentsValue = useMemo(() => ({
    transmissionStatus, transmissionError, torrents, isTorrentLoading, isTorrentUploading,
    torrentMessage, refreshTorrents, uploadTorrent, toggleTorrentTransfer, removeTorrent,
    selectTorrentFiles, enableTorrentStreaming, reportTorrentFocus,
  }), [
    transmissionStatus, transmissionError, torrents, isTorrentLoading, isTorrentUploading,
    torrentMessage, refreshTorrents, uploadTorrent, toggleTorrentTransfer, removeTorrent,
    selectTorrentFiles, enableTorrentStreaming, reportTorrentFocus,
  ]);

  const historyValue = useMemo(() => ({
    watchHistory, watchLater, toggleWatchLater, markWatched, clearWatchHistory,
  }), [
    watchHistory, watchLater, toggleWatchLater, markWatched, clearWatchHistory,
  ]);

  const syncValue = useMemo(() => ({ historySync, retryHistorySync }), [historySync, retryHistorySync]);

  return (
    <AppContext value={appValue}>
      <PlaybackContext value={playbackValue}>
        <TransfersContext value={transfersValue}>
          <TorrentsContext value={torrentsValue}>
            <HistoryContext value={historyValue}>
              <SyncContext value={syncValue}>
                {children}
              </SyncContext>
            </HistoryContext>
          </TorrentsContext>
        </TransfersContext>
      </PlaybackContext>
    </AppContext>
  );
}
