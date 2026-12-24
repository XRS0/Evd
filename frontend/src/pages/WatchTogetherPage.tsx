import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Check, Copy, Film, Link, Loader2, LogOut, Play, RefreshCw, SkipForward, Users, Wifi, WifiOff } from "lucide-react";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Select } from "../components/ui/select";
import { VideoPlayer, type MediaReadiness, type VideoPlayerActions } from "../components/VideoPlayer";
import { useAuth } from "../contexts/AuthContext";
import { useAppContext, useTorrents, type VideoItem } from "../contexts/AppContext";
import { bufferedAhead, PlaybackSync, READINESS_INTERVAL_MS, TARGET_TOLERANCE_SEC, roomTime, sampleWatchClock, watchRequest, WatchRequestError, type WatchClock } from "../lib/watchSync";
import { prepareVideoSource, type PreparedVideoSource, type PreparationStatus, type MediaSelection } from "../lib/prepareVideoSource";
import { useMediaDetails } from "../lib/media";
import { useNextRoomEpisode } from "../lib/useImportedSeries";
import { getVideoTitle } from "../lib/utils";
import { RoomLobby } from "../components/RoomLobby";
import { RoomChat } from "../components/RoomChat";
import { mergeRoomSnapshot } from "../lib/roomSnapshot";
import { EMPTY_ROOM_RUNTIME, readinessLabels, type RoomSnapshot as HubSnapshot, type RoomConnection as Connection, type RoomCommand, type RoomEvent, type RoomRuntime } from "../lib/watchRoom";

const RoomPlayer = React.memo(VideoPlayer);

function extractHubId(value: string) {
  const trimmed = value.trim();
  try {
    const candidate = new URL(trimmed, window.location.origin).searchParams.get("hub") || trimmed.replace(/^hub=/, "");
    return /^[a-zA-Z0-9_-]{1,80}$/.test(candidate) ? candidate : "";
  } catch { return ""; }
}
const videoName = (path: string) => path.split(/[\\/]/).pop() || path;

// Native selects walk their options during reconciliation. Keep a large
// library out of chat, presence and diagnostic updates.
const RoomVideoSelect = React.memo(function RoomVideoSelect({ videos, currentPath, value, disabled, onSelect }: {
  videos: VideoItem[];
  currentPath?: string;
  value: string;
  disabled: boolean;
  onSelect: (path: string) => void;
}) {
  const inRoom = currentPath !== undefined;
  const fallback = currentPath ?? value;
  const options = useMemo(() => videos.map(video => (
    <option key={video.path} value={video.path}>{inRoom ? getVideoTitle(video.path) : video.name}</option>
  )), [videos, inRoom]);
  return (
    <Select id={inRoom ? "room-video" : "create-video"} className={inRoom ? "@min-[560px]:flex-1" : undefined}
      value={value} onChange={event => onSelect(event.target.value)} disabled={disabled}>
      {!inRoom && <option value="" disabled>Выберите видео</option>}
      {fallback && !videos.some(video => video.path === fallback) && <option value={fallback}>{inRoom ? getVideoTitle(fallback) : videoName(fallback)}</option>}
      {options}
    </Select>
  );
});

export const WatchTogetherPage = React.memo(function WatchTogetherPage({ roomId, onRoomChange, onLeave, visible, videoRef, onRuntimeChange }: {
  roomId: string;
  onRoomChange: (id: string) => void;
  onLeave: () => void;
  visible: boolean;
  videoRef: React.RefObject<HTMLVideoElement | null>;
  onRuntimeChange: (state: RoomRuntime) => void;
}) {
  const { user, logout } = useAuth();
  const {
    addToast, activeVideo: libraryVideo, playbackKind: libraryPlaybackKind, updateWatchHistory, videos,
  } = useAppContext();
  const { torrents } = useTorrents();
  const navigate = useNavigate();
  const [source, setSource] = useState<{ path: string; url: string; kind: "idle" | PreparedVideoSource["kind"]; preparation: PreparationStatus | null; error: string }>({
    path: "", url: "", kind: "idle", preparation: null, error: "",
  });
  const { url: playbackUrl, kind: playbackKind, preparation: playbackPreparation, error: playerError } = source;
  const [hub, setHub] = useState<HubSnapshot | null>(null);
  const [connection, setConnection] = useState<Connection>("idle");
  const [roomError, setError] = useState<string | Error>("");
  const error = roomError instanceof Error ? roomError.message : roomError;
  const signInRequired = roomError instanceof WatchRequestError && roomError.status === 401;
  const [notice, setNotice] = useState("");
  const [creating, setCreating] = useState(false);
  const [joinInput, setJoinInput] = useState(roomId);
  const [selection, setSelection] = useState("");
  const [commandPending, setCommandPending] = useState(false);
  const chatDraft = useRef("");
  const [copied, setCopied] = useState(false);
  const [reconnectKey, setReconnectKey] = useState(0);
  const [mediaRetry, setMediaRetry] = useState(0);
  const [localStatus, setLocalStatus] = useState<MediaReadiness["status"]>("loading");
  const diagnosticsRef = useRef<HTMLDetailsElement>(null);
  const [diagnostics, setDiagnostics] = useState({ buffer: 0, latency: 0, calibrated: false, lag: 0 });
  const [unreadCount, setUnreadCount] = useState(0);
  const [localAudio, setLocalAudio] = useState({ volume: 0.8, muted: false });
  const [personalTracks, setPersonalTracks] = useState<{ path: string; audioIndex?: number; subtitleIndex: number | null; bitmapIndex?: number }>({ path: "", subtitleIndex: null });
  const [trackError, setTrackError] = useState("");
  const [originalPath, setOriginalPath] = useState("");
  const localActionsRef = useRef<VideoPlayerActions | null>(null);
  const lastHistorySaveRef = useRef(0);
  const pageRef = useRef<HTMLDivElement>(null);
  useEffect(() => { if (visible) pageRef.current?.scrollIntoView({ block: "start" }); }, [roomId, visible]);
  const hubRef = useRef<HubSnapshot | null>(null);
  const connectionRef = useRef<Connection>("idle");
  const pendingRef = useRef<{ optimisticVersion?: number } | null>(null);
  const creatingRef = useRef(false);
  const roomAbortRef = useRef<AbortController | null>(null);
  const clockRef = useRef<WatchClock>({ samples: [], offset: null, latencyMs: 0 });
  const receivedAtRef = useRef(0);
  const blockedRef = useRef(false);
  const playPendingRef = useRef<HTMLVideoElement | null>(null);
  const sourceRef = useRef("");
  const sourcePathRef = useRef("");
  const readinessRef = useRef<{ key: string; state: MediaReadiness } | null>(null);
  const syncRef = useRef(new PlaybackSync());
  const mediaRecoveryRef = useRef({ attempts: 0, lastAttempt: -Infinity, healthySince: 0 });
  const scheduleReportRef = useRef<() => void>(() => undefined);
  const networkFailureRef = useRef<(failure: unknown) => void>(() => undefined);
  const inviteRef = useRef<HTMLInputElement>(null);
  const copyTimerRef = useRef<number | null>(null);
  const sourceMatches = source.path === hub?.videoPath;
  sourceRef.current = sourceMatches ? playbackUrl : "";
  sourcePathRef.current = sourceMatches ? source.path : "";
  const selectedPath = selection || (libraryPlaybackKind !== "live" ? libraryVideo?.path : "") || videos[0]?.path || "";
  const inviteLink = `${window.location.origin}/watch-together?hub=${encodeURIComponent(roomId)}`;
  const metadata = useMediaDetails(hub?.videoPath);
  const personalScope = `evd:personal:${encodeURIComponent(user?.id || user?.username || "")}`;
  const audioIndex = personalTracks.path === hub?.videoPath && (!metadata.details || metadata.details.audioTracks.some(track => track.index === personalTracks.audioIndex)) ? personalTracks.audioIndex : undefined;
  const subtitleIndex = personalTracks.path === hub?.videoPath && (!metadata.details || metadata.details.subtitleTracks.some(track => track.index === personalTracks.subtitleIndex)) ? personalTracks.subtitleIndex : null;
  const selectedSubtitle = metadata.details?.subtitleTracks.find(track => track.index === subtitleIndex);
  const burnInSubtitleIndex = selectedSubtitle?.kind === "bitmap" ? selectedSubtitle.index : !metadata.details && personalTracks.path === hub?.videoPath ? personalTracks.bitmapIndex : undefined;
  const waitingForTrackMetadata = (audioIndex !== undefined || subtitleIndex !== null) && metadata.loading;
  const nextEpisode = useNextRoomEpisode(torrents, hub?.videoPath, videos);
  const canControl = !!hub && (hub.controlMode !== "host" || hub.ownerId === user?.id);

  const onLocalAudioChange = useCallback((audio: { volume: number; muted: boolean }) => {
    setLocalAudio(previous => previous.volume === audio.volume && previous.muted === audio.muted ? previous : audio);
  }, []);
  useEffect(() => {
    onRuntimeChange(roomId ? {
      title: hub?.videoPath ? getVideoTitle(hub.videoPath) : "",
      connection, status: hub?.status || "paused", localStatus,
      preparationPhase: playbackPreparation?.phase || null,
      volume: localAudio.volume, muted: localAudio.muted, hasVideo: !!playbackUrl, unreadCount,
    } : EMPTY_ROOM_RUNTIME);
  }, [roomId, hub?.videoPath, hub?.status, connection, localStatus, playbackPreparation?.phase, localAudio, playbackUrl, unreadCount, onRuntimeChange]);

  const recordProgress = useCallback((video: HTMLVideoElement, force = false) => {
    const path = hubRef.current?.videoPath;
    if (!path || sourcePathRef.current !== path || !Number.isFinite(video.currentTime) || !Number.isFinite(video.duration) || video.duration <= 0) return;
    const now = Date.now();
    if (!force && !video.ended && now - lastHistorySaveRef.current < 5000) return;
    lastHistorySaveRef.current = now;
    updateWatchHistory({ path, title: getVideoTitle(path), currentTime: video.currentTime, duration: video.duration, lastWatchedAt: now, ...(video.ended ? { completed: true } : {}) });
  }, [updateWatchHistory]);

  const changeConnection = useCallback((value: Connection) => {
    connectionRef.current = value;
    setConnection(value);
  }, []);

  const roomPosition = useCallback((state: HubSnapshot, now = performance.now()) => {
    return roomTime(state, now, receivedAtRef.current, clockRef.current.offset);
  }, []);

  const applyPlayback = useCallback(() => {
    const state = hubRef.current;
    const video = videoRef.current;
    if (!state || !video) return;
    if (connectionRef.current !== "connected") { if (!video.paused) video.pause(); return; }
    // A local play/pause acts on the element immediately. A newer room version
    // must take effect even if the command's HTTP response is still in flight.
    if (pendingRef.current?.optimisticVersion === state.stateVersion) return;
    if (video.readyState < 1 || state.videoPath !== sourcePathRef.current || !sourceRef.current
      || video.getAttribute("src") !== sourceRef.current) return;
    const now = performance.now();
    const ready = readinessRef.current?.state.status === "ready";
    if (!syncRef.current.apply(video, state, roomPosition(state, now), now, ready)) return;
    if (!video.paused) blockedRef.current = false;
    if (video.paused && !video.ended && video.readyState >= 2 && !video.error
      && !blockedRef.current && playPendingRef.current !== video) {
      playPendingRef.current = video;
      void video.play().catch((failure: DOMException) => {
        if (videoRef.current !== video || connectionRef.current !== "connected") return;
        if (failure.name === "NotAllowedError") {
          blockedRef.current = true;
          video.dispatchEvent(new Event("playbackblocked"));
        }
      }).finally(() => { if (playPendingRef.current === video) playPendingRef.current = null; });
    }
  }, [roomPosition, videoRef]);

  const reportStatus = useCallback(() => {
    const state = hubRef.current;
    const video = videoRef.current;
    const measured = readinessRef.current;
    let status: MediaReadiness["status"] = state && measured?.key === `${state.videoPath}:${state.mediaVersion}` ? measured.state.status : "loading";
    const hasSource = video && state?.videoPath === sourcePathRef.current && sourceRef.current && video.getAttribute("src") === sourceRef.current;
    if (syncRef.current.failed) return "error";
    if (status === "ready" && (!video || !hasSource || video.seeking || syncRef.current.aligning
      || (state?.status !== "playing" && Math.abs(video.currentTime - Math.min(Number.isFinite(video.duration) ? video.duration : Infinity, state?.basePositionSec ?? 0)) > TARGET_TOLERANCE_SEC))) {
      status = "loading";
    }
    return status;
  }, []);

  const reportState = useCallback(() => {
    const video = videoRef.current;
    const buffer = video && sourceRef.current && video.getAttribute("src") === sourceRef.current ? bufferedAhead(video) : 0;
    return {
      status: reportStatus(),
      bufferedAheadSec: Math.min(3600, Math.round(buffer * 10) / 10),
      latencyMs: Math.min(60000, clockRef.current.latencyMs),
    };
  }, [reportStatus, videoRef]);

  const updateDiagnostics = useCallback(() => {
    if (!diagnosticsRef.current?.open) return;
    const measured = reportState();
    const current = hubRef.current;
    const video = videoRef.current;
    const next = {
      buffer: Math.round(measured.bufferedAheadSec),
      latency: measured.latencyMs,
      calibrated: clockRef.current.offset !== null,
      lag: current?.status === "playing" && video ? Math.max(0, Math.round(roomPosition(current) - video.currentTime)) : 0,
    };
    setDiagnostics(previous => previous.buffer === next.buffer && previous.latency === next.latency
      && previous.calibrated === next.calibrated && previous.lag === next.lag ? previous : next);
  }, [reportState, roomPosition, videoRef]);

  const onReadiness = useCallback((state: MediaReadiness) => {
    if (state.status === "ready" && playbackPreparation?.phase === "loading") setSource(previous => previous.preparation?.phase === "loading" ? { ...previous, preparation: null } : previous);
    if (state.status === "ready") blockedRef.current = false;
    applyPlayback();
    const current = hubRef.current;
    if (!current || (current.videoPath !== sourcePathRef.current && state.status !== "loading")) return;
    readinessRef.current = { key: `${current.videoPath}:${current.mediaVersion}`, state };
    scheduleReportRef.current();
  }, [applyPlayback, playbackPreparation?.phase]);

  const acceptSnapshot = useCallback((next: HubSnapshot, refreshPosition = false) => {
    const previous = hubRef.current;
    if (previous && previous.id !== next.id) return false;
    const newerPlayback = !previous || next.stateVersion > previous.stateVersion;
    const merged = mergeRoomSnapshot(previous, next, refreshPosition);
    // A viewer may rejoin minutes later without a state version change.
    if (newerPlayback || (refreshPosition && next.stateVersion === merged.stateVersion)) {
      receivedAtRef.current = performance.now();
    }
    if (merged === previous) return false;
    if (newerPlayback) {
      if (!previous || next.videoPath !== previous.videoPath || next.mediaVersion !== previous.mediaVersion
        || (next.status !== "playing" && next.status !== previous.status)) {
        syncRef.current.realign();
        readinessRef.current = null;
      }
      if (!previous || previous.videoPath !== next.videoPath) {
        blockedRef.current = false;
        mediaRecoveryRef.current = { attempts: 0, lastAttempt: -Infinity, healthySince: 0 };
      }
    }
    hubRef.current = merged;
    setHub(merged);
    if (newerPlayback) scheduleReportRef.current();
    return newerPlayback;
  }, []);

  const refreshRoom = useCallback(async (id: string, signal: AbortSignal) => {
    const data = await watchRequest<{ hub: HubSnapshot }>(`/api/watch-hubs/${encodeURIComponent(id)}`, signal);
    if (!signal.aborted) acceptSnapshot(data.hub, true);
  }, [acceptSnapshot]);

  useEffect(() => {
    // Only a different room clears the draft. A reconnect keeps the media element and source.
    if (hubRef.current?.id !== roomId) {
      hubRef.current = null;
      setHub(null);
      setUnreadCount(0);
      setTrackError("");
      setNotice("");
      chatDraft.current = "";
      setSelection("");
      setCopied(false);
      readinessRef.current = null;
      mediaRecoveryRef.current = { attempts: 0, lastAttempt: -Infinity, healthySince: 0 };
      syncRef.current = new PlaybackSync();
      clockRef.current = { samples: [], offset: null, latencyMs: 0 };
      blockedRef.current = false;
    }
    setError("");
    creatingRef.current = false;
    setCreating(false);
    pendingRef.current = null;
    setCommandPending(false);
    const controller = new AbortController();
    roomAbortRef.current = controller;
    const { signal } = controller;
    let events: EventSource | null = null;
    let attemptController: AbortController | null = null;
    let reconnectTimer: number | undefined;
    let reportTimer: number | undefined;
    let viewerId = "";
    let checkStreamError = false;
    let attempts = 0;
    let streamOpenedAt = 0;
    let heartbeatAt = 0;
    let wallHeartbeatAt = 0;
    const stale = () => performance.now() - heartbeatAt > 15000 || Date.now() - wallHeartbeatAt > 15000;
    let reporting = false;
    let lastReportAt = -Infinity;
    let lastReportKey = "";
    let sampling = false;
    let clockSamplesRemaining = 3;
    let nextSampleAt = 0;
    let terminal = false;

    const closeStream = () => {
      events?.close();
      events = null;
      attemptController?.abort();
      attemptController = null;
      viewerId = "";
      if (pendingRef.current) pendingRef.current.optimisticVersion = undefined;
      reporting = false;
      sampling = false;
      streamOpenedAt = 0;
      window.clearTimeout(reportTimer);
      reportTimer = undefined;
      videoRef.current?.pause();
    };
    const stop = (failure: Error) => {
      terminal = true;
      closeStream();
      window.clearTimeout(reconnectTimer);
      changeConnection("error");
      setError(failure);
      controller.abort();
    };
    const reconnect = (failure?: unknown, immediately = false) => {
      if (signal.aborted || terminal) return;
      if (failure instanceof WatchRequestError && [400, 401, 404].includes(failure.status)) {
        stop(failure);
        return;
      }
      closeStream();
      changeConnection(hubRef.current ? "reconnecting" : "connecting");
      if (!hubRef.current) setError(navigator.onLine ? "Не удалось подключиться к комнате. Пробуем ещё раз…" : "Нет сети. Подключимся к комнате, когда связь восстановится.");
      if (reconnectTimer !== undefined) {
        if (!immediately) return;
        window.clearTimeout(reconnectTimer);
      }
      const delay = immediately ? 0 : Math.min(15000, 750 * 2 ** Math.min(attempts++, 5) * (0.8 + Math.random() * 0.4));
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = undefined;
        if (signal.aborted || terminal) return;
        if (!navigator.onLine) { reconnect(); return; }
        void connect();
      }, delay);
    };
    networkFailureRef.current = failure => {
      if (!(failure instanceof WatchRequestError) || failure.status === 0 || failure.status >= 500 || [401, 404, 429].includes(failure.status)) reconnect(failure);
    };
    const sampleClock = async () => {
      const streamSignal = attemptController?.signal;
      if (!streamSignal || streamSignal.aborted || sampling || !viewerId || terminal || !navigator.onLine) return;
      sampling = true;
      const sent = performance.now();
      try {
        const pong = await watchRequest<{ serverTimestampMs: number }>("/api/watch-hubs/ping", streamSignal, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ clientTimestampMs: Date.now() }),
        }, 5000);
        if (!streamSignal.aborted) sampleWatchClock(clockRef.current, sent, performance.now(), pong.serverTimestampMs);
      } catch (failure) {
        if (!streamSignal.aborted && failure instanceof WatchRequestError && failure.status === 401) stop(failure);
      } finally {
        if (!streamSignal.aborted) {
          sampling = false;
          nextSampleAt = performance.now() + (--clockSamplesRemaining > 0 ? 750 : 30000);
        }
      }
    };
    const report = async () => {
      reportTimer = undefined;
      const state = hubRef.current;
      const reportViewer = viewerId;
      const streamSignal = attemptController?.signal;
      if (!streamSignal || streamSignal.aborted || reporting || !state || !reportViewer || connectionRef.current !== "connected") return;
      const measured = reportState();
      const key = `${state.videoPath}:${state.mediaVersion}:${measured.status}`;
      if (key === lastReportKey && performance.now() - lastReportAt < READINESS_INTERVAL_MS) return;
      reporting = true;
      lastReportAt = performance.now();
      lastReportKey = key;
      try {
        await watchRequest<void>(`/api/watch-hubs/${encodeURIComponent(roomId)}/readiness`, streamSignal, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ viewerId: reportViewer, videoPath: state.videoPath, mediaVersion: state.mediaVersion, ...measured }),
        }, 5000);
      } catch (failure) {
        if (!streamSignal.aborted && viewerId === reportViewer) {
          if (failure instanceof WatchRequestError && failure.status === 403) reconnect();
          else networkFailureRef.current(failure);
        }
      } finally {
        if (!streamSignal.aborted) {
          reporting = false;
          scheduleReportRef.current();
        }
      }
    };
    scheduleReportRef.current = () => {
      const state = hubRef.current;
      if (!state || !viewerId || signal.aborted || reporting || reportTimer !== undefined || connectionRef.current !== "connected") return;
      const key = `${state.videoPath}:${state.mediaVersion}:${reportStatus()}`;
      if (key !== lastReportKey || performance.now() - lastReportAt >= READINESS_INTERVAL_MS) reportTimer = window.setTimeout(() => void report(), 100);
    };
    const connect = async () => {
      if (signal.aborted || terminal) return;
      const attempt = new AbortController();
      attemptController = attempt;
      const abortAttempt = () => attempt.abort();
      signal.addEventListener("abort", abortAttempt, { once: true });
      try {
        // The first SSE frame already contains the full room. EventSource
        // hides HTTP status codes, so diagnose a failed handshake with a GET.
        if (checkStreamError) await refreshRoom(roomId, attempt.signal);
        if (signal.aborted || attempt.signal.aborted) return;
        checkStreamError = true;
        const stream = new EventSource(`/api/watch-hubs/${encodeURIComponent(roomId)}/events`);
        events = stream;
        streamOpenedAt = performance.now();
        heartbeatAt = streamOpenedAt;
        wallHeartbeatAt = Date.now();
        stream.addEventListener("heartbeat", event => {
          if (events !== stream || signal.aborted) return;
          try {
            const heartbeat = JSON.parse((event as MessageEvent).data) as { serverTimestampMs: number };
            if (Number.isFinite(heartbeat.serverTimestampMs)) {
              if (stale()) { reconnect(undefined, true); return; }
              heartbeatAt = performance.now();
              wallHeartbeatAt = Date.now();
            }
          } catch { /* A malformed heartbeat must not extend the liveness deadline. */ }
        });
        stream.onmessage = message => {
          if (events !== stream || signal.aborted) return;
          try {
            const event = JSON.parse(message.data) as RoomEvent;
            if (!viewerId) {
              if (event.hub?.id !== roomId || !event.viewerId) return;
              viewerId = event.viewerId;
              checkStreamError = false;
              lastReportKey = "";
              lastReportAt = -Infinity;
              clockRef.current = { samples: [], offset: null, latencyMs: 0 };
              clockSamplesRemaining = 3;
              void sampleClock();
              acceptSnapshot(event.hub, true);
              syncRef.current.realign();
              attempts = 0;
              changeConnection("connected");
              setError("");
              applyPlayback();
              scheduleReportRef.current();
              return;
            }
            if (event.hub?.id === roomId) {
              if (acceptSnapshot(event.hub)) applyPlayback();
            } else if (event.type === "readiness" && event.hubId === roomId && event.members && event.presenceVersion !== undefined) {
              const current = hubRef.current;
              if (current && event.presenceVersion > current.presenceVersion) {
                hubRef.current = { ...current, members: event.members, presenceVersion: event.presenceVersion };
                setHub(hubRef.current);
              }
            }
          } catch { reconnect(); }
        };
        stream.onerror = () => { if (events === stream) reconnect(); };
      } catch (failure) {
        if (!signal.aborted && !attempt.signal.aborted) reconnect(failure);
      } finally {
        signal.removeEventListener("abort", abortAttempt);
      }
    };
    if (!roomId) changeConnection("idle");
    else if (!/^[a-zA-Z0-9_-]{1,80}$/.test(roomId)) stop(new Error("Некорректная ссылка на комнату."));
    else {
      changeConnection(hubRef.current ? "reconnecting" : "connecting");
      if (navigator.onLine) void connect();
      else reconnect();
    }
    const tick = roomId ? window.setInterval(() => {
      if (signal.aborted) return;
      const now = performance.now();
      if (events && (stale() || (!viewerId && now - streamOpenedAt > 15000))) reconnect();
      if (now >= nextSampleAt) void sampleClock();
      applyPlayback();
      scheduleReportRef.current();
      const status = reportStatus();
      const current = hubRef.current;
      const video = videoRef.current;
      const recovery = mediaRecoveryRef.current;
      if (current && video?.error?.code === 2 && connectionRef.current === "connected"
        && navigator.onLine && current.videoPath === sourcePathRef.current && sourceRef.current && video.getAttribute("src") === sourceRef.current) {
        recovery.healthySince = 0;
        if (recovery.attempts < 2 && now - recovery.lastAttempt >= 10000) {
          recovery.attempts++;
          recovery.lastAttempt = now;
          readinessRef.current = null;
          syncRef.current.realign();
          video.load();
          setNotice(`Связь прервалась. Перезагружаем видео на вашем устройстве (попытка ${recovery.attempts} из 2). Громкость и общий просмотр не изменятся.`);
        } else if (recovery.attempts >= 2) {
          setNotice("Не удалось восстановить связь. Проверьте подключение и нажмите «Повторить» в плеере.");
        }
      } else if (video && !video.error && status === "ready" && connectionRef.current === "connected") {
        recovery.healthySince ||= now;
        if (now - recovery.healthySince >= 60000) recovery.attempts = 0;
      } else {
        recovery.healthySince = 0;
      }
      setLocalStatus(status);
      updateDiagnostics();
    }, 1000) : undefined;
    const onVisible = () => {
      if (document.hidden || signal.aborted || !roomId) return;
      if (events && stale()) reconnect(undefined, true);
      else void sampleClock();
    };
    const onOffline = () => { if (roomId) reconnect(); };
    const onOnline = () => { if (roomId) reconnect(undefined, true); };
    window.addEventListener("offline", onOffline);
    window.addEventListener("online", onOnline);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      controller.abort();
      closeStream();
      window.clearInterval(tick);
      window.clearTimeout(reconnectTimer);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", onVisible);
      scheduleReportRef.current = () => undefined;
      networkFailureRef.current = () => undefined;
      if (roomAbortRef.current === controller) roomAbortRef.current = null;
      connectionRef.current = "idle";
    };
  }, [roomId, reconnectKey, acceptSnapshot, applyPlayback, changeConnection, refreshRoom, reportState, reportStatus, updateDiagnostics, videoRef]);

  useEffect(() => {
    const path = hub?.videoPath || "";
    let savedSelection: MediaSelection = {};
    let savedSubtitle: number | null = null;
    try {
      const stored = JSON.parse(localStorage.getItem(`${personalScope}:selection:${path}`) || "{}");
      if (Number.isInteger(stored?.audioIndex) && stored.audioIndex >= 0) savedSelection.audioIndex = stored.audioIndex;
      if (Number.isInteger(stored?.subtitleIndex) && stored.subtitleIndex >= 0) savedSelection.subtitleIndex = stored.subtitleIndex;
      const fullSubtitle = localStorage.getItem(`${personalScope}:subtitle:${path}`);
      const candidate = fullSubtitle === null ? savedSelection.subtitleIndex : JSON.parse(fullSubtitle);
      savedSubtitle = Number.isInteger(candidate) && candidate >= 0 ? candidate : null;
    } catch { /* Default tracks remain available when preferences cannot be read. */ }
    setPersonalTracks({ path, audioIndex: savedSelection.audioIndex, subtitleIndex: savedSubtitle, bitmapIndex: savedSelection.subtitleIndex });
  }, [hub?.videoPath, personalScope]);

  useEffect(() => {
    const path = hub?.videoPath;
    if (!path) {
      setSource({ path: "", url: "", kind: "idle", preparation: null, error: "" });
      return;
    }
    if (originalPath === path) {
      setSource({ path, url: `/api/stream/${encodeURIComponent(path)}`, kind: "direct", preparation: null, error: "" });
      return;
    }
    if (personalTracks.path !== path || waitingForTrackMetadata) return;
    const controller = new AbortController();
    blockedRef.current = false;
    setTrackError("");
    setSource(previous => previous.path === path ? { ...previous, preparation: null, error: "" } : { path, url: "", kind: "vod", preparation: null, error: "" });
    void prepareVideoSource(path, controller.signal, preparation => {
      if (!controller.signal.aborted) setSource(previous => ({ ...previous, preparation }));
    }, { audioIndex, subtitleIndex: burnInSubtitleIndex }).then(prepared => {
      if (!controller.signal.aborted) setSource(previous => ({ ...previous, path, ...prepared, error: "" }));
    }).catch(failure => {
      if (controller.signal.aborted) return;
      const message = failure instanceof Error ? failure.message : "Не удалось подготовить видео";
      if (sourcePathRef.current === path && sourceRef.current) {
        setTrackError(`${message}. Пока продолжает играть предыдущая дорожка.`);
        setSource(previous => ({ ...previous, preparation: null }));
      } else setSource(previous => ({ ...previous, preparation: null, error: message }));
    });
    return () => controller.abort();
  }, [hub?.videoPath, mediaRetry, personalTracks.path, audioIndex, burnInSubtitleIndex, waitingForTrackMetadata, originalPath]);
  useEffect(() => {
    // Switching the personal audio track changes the URL, not the room version.
    readinessRef.current = null;
    syncRef.current.realign();
    applyPlayback();
  }, [playbackUrl, applyPlayback]);
  useEffect(() => () => { if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current); }, []);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const save = () => recordProgress(video, true);
    video.addEventListener("pause", save);
    return () => { video.removeEventListener("pause", save); save(); };
  }, [playbackUrl, recordProgress, videoRef]);

  const sendCommand = useCallback(async (command: RoomCommand) => {
    const state = hubRef.current;
    const signal = roomAbortRef.current?.signal;
    if (!state || !signal || signal.aborted || pendingRef.current || connectionRef.current !== "connected") return;
    if ((command.action === "set_control_mode" || command.action === "set_wait_for_everyone" || state.controlMode === "host") && state.ownerId !== user?.id) {
      setNotice("Общим воспроизведением и настройками управляет организатор.");
      return;
    }
    if (command.action === "ended" && state.status !== "playing") return;
    pendingRef.current = command.action === "play" || command.action === "pause"
      ? { optimisticVersion: state.stateVersion } : {};
    setCommandPending(true);
    setNotice("");
    try {
      const data = await watchRequest<{ event: { hub: HubSnapshot } }>(`/api/watch-hubs/${encodeURIComponent(state.id)}/control`, signal, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(command.action === "set_control_mode" ? { ...command, expectedControlVersion: state.controlVersion } : { ...command, expectedVersion: state.stateVersion }),
      });
      if (!signal.aborted) {
        acceptSnapshot(data.event.hub);
        if (command.action === "video") setSelection("");
      }
    } catch (failure) {
      if (signal.aborted) return;
      if (failure instanceof WatchRequestError && failure.status === 409) {
        try {
          await refreshRoom(state.id, signal);
          if (!signal.aborted) setNotice("Другой зритель одновременно изменил воспроизведение. Ваш плеер уже синхронизирован.");
        } catch (refreshFailure) { if (!signal.aborted) networkFailureRef.current(refreshFailure); }
      } else {
        setNotice(`${failure instanceof Error ? failure.message : "Не удалось изменить воспроизведение."} Повторно отправлять команду не будем. Плеер синхронизируется с комнатой.`);
        networkFailureRef.current(failure);
      }
    } finally {
      if (!signal.aborted) { pendingRef.current = null; setCommandPending(false); applyPlayback(); scheduleReportRef.current(); }
    }
  }, [acceptSnapshot, applyPlayback, refreshRoom, user?.id]);

  const createRoom = async () => {
    const signal = roomAbortRef.current?.signal;
    if (!selectedPath || creatingRef.current || !signal || signal.aborted) return;
    creatingRef.current = true;
    setCreating(true);
    setError("");
    try {
      const data = await watchRequest<{ hub: HubSnapshot }>("/api/watch-hubs", signal, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ videoPath: selectedPath, currentTime: 0, playing: false }),
      });
      if (!signal.aborted) onRoomChange(data.hub.id);
    } catch (failure) {
      if (!signal.aborted) setError(failure instanceof Error ? failure : "Не удалось создать комнату.");
    } finally {
      if (!signal.aborted) { creatingRef.current = false; setCreating(false); }
    }
  };
  const joinRoom = (event: React.FormEvent) => {
    event.preventDefault();
    const id = extractHubId(joinInput);
    if (!id) { setError("Укажите код комнаты или ссылку приглашения."); return; }
    onRoomChange(id);
  };
  const copyInvite = async () => {
    let success = false;
    try { await navigator.clipboard.writeText(inviteLink); success = true; } catch {
      inviteRef.current?.focus();
      inviteRef.current?.select();
      success = document.execCommand("copy");
    }
    setCopied(success);
    if (!success) setNotice("Выделите и скопируйте ссылку приглашения ниже.");
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopied(false), 2500);
  };
  const sendChat = useCallback(async (text: string) => {
    const signal = roomAbortRef.current?.signal;
    if (!text || !signal || signal.aborted || connectionRef.current !== "connected") return false;
    try {
      const data = await watchRequest<{ event: { hub: HubSnapshot } }>(`/api/watch-hubs/${encodeURIComponent(roomId)}/chat`, signal, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }),
      });
      if (!signal.aborted) {
        // A chat response can arrive before a concurrent seek or pause on SSE.
        if (acceptSnapshot(data.event.hub)) applyPlayback();
        return true;
      }
    } catch (failure) {
      if (!signal.aborted) {
        addToast({ type: "error", message: `${failure instanceof Error ? failure.message : "Не удалось подтвердить доставку."} Черновик сохранён. Проверьте чат перед повторной отправкой.` });
        networkFailureRef.current(failure);
      }
    }
    return false;
  }, [acceptSnapshot, addToast, applyPlayback, roomId]);
  const resync = async () => {
    const signal = roomAbortRef.current?.signal;
    if (!signal || signal.aborted || pendingRef.current) return;
    pendingRef.current = {};
    setCommandPending(true);
    try {
      await refreshRoom(roomId, signal);
      if (!signal.aborted) {
        syncRef.current.realign();
        setNotice("Позиция просмотра обновлена. Видео синхронизируется после загрузки. У остальных зрителей просмотр продолжается.");
      }
    } catch (failure) {
      if (!signal.aborted) {
        setNotice(failure instanceof Error ? failure.message : "Не удалось обновить состояние комнаты.");
        networkFailureRef.current(failure);
      }
    } finally { if (!signal.aborted) { pendingRef.current = null; setCommandPending(false); applyPlayback(); } }
  };

  const retryMedia = useCallback(() => {
    blockedRef.current = false;
    readinessRef.current = null;
    mediaRecoveryRef.current = { attempts: 0, lastAttempt: -Infinity, healthySince: 0 };
    syncRef.current.realign();
    setOriginalPath("");
    setMediaRetry(value => value + 1);
  }, []);
  const persistTracks = useCallback((nextAudio: number | undefined, nextSubtitle: number | null, bitmapIndex: number | undefined) => {
    const path = hubRef.current?.videoPath;
    if (!path) return;
    setTrackError("");
    setPersonalTracks({ path, audioIndex: nextAudio, subtitleIndex: nextSubtitle, bitmapIndex });
    try {
      localStorage.setItem(`${personalScope}:selection:${path}`, JSON.stringify({ audioIndex: nextAudio, subtitleIndex: bitmapIndex }));
      localStorage.setItem(`${personalScope}:subtitle:${path}`, JSON.stringify(nextSubtitle));
    } catch { /* Local selection remains functional without storage. */ }
  }, [personalScope]);

  const prepareLocalPlayer = useCallback(() => localActionsRef.current?.prepare(), []);
  // Play on an ended room resets the position atomically on the server.
  const startForEveryone = useCallback(() => void sendCommand({ action: "play" }), [sendCommand]);
  const status = hub?.status;
  const playbackRate = hub?.playbackRate;
  const sharedPlayback = useMemo(() => status && playbackRate !== undefined ? { status, playbackRate } : undefined, [status, playbackRate]);
  const videoPath = hub?.videoPath;
  const trackProps = useMemo(() => ({
    onPlayOriginal: videoPath?.toLowerCase().endsWith(".mp4") ? () => {
      setPersonalTracks({ path: videoPath, subtitleIndex: selectedSubtitle?.kind === "text" ? subtitleIndex : null });
      setOriginalPath(videoPath);
    } : undefined,
    onAudioTrackChange: (index: number) => {
      setOriginalPath("");
      persistTracks(index, subtitleIndex, burnInSubtitleIndex);
    },
    onSubtitleTrackChange: (index: number | null) => {
      const track = metadata.details?.subtitleTracks.find(item => item.index === index);
      if (track?.kind === "bitmap" || burnInSubtitleIndex !== undefined) setOriginalPath("");
      persistTracks(audioIndex, index, track?.kind === "bitmap" ? track.index : undefined);
    },
    subtitleTrack: videoPath && selectedSubtitle?.kind === "text" ? {
      src: `/api/media/subtitles?path=${encodeURIComponent(videoPath)}&stream=${selectedSubtitle.index}`,
      label: selectedSubtitle.title || selectedSubtitle.language || `Дорожка ${selectedSubtitle.index + 1}`,
      srclang: selectedSubtitle.language || "und",
    } : undefined,
  }), [videoPath, selectedSubtitle, subtitleIndex, audioIndex, burnInSubtitleIndex, metadata.details, persistTracks]);

  if (!roomId) return (
    <div ref={pageRef} className="@container space-y-6">
      <header className="space-y-2">
        <h1 className="page-title">Смотрим вместе</h1>
        <p className="page-description">Смотрите видео одновременно с друзьями и обсуждайте его в чате.</p>
      </header>
      {error && <p role="alert" className="rounded-xl border border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive [overflow-wrap:anywhere]">{error}</p>}
      {signInRequired && <Button variant="outline" onClick={async () => { await logout(); navigate("/auth", { state: { from: "/watch-together" } }); }}>Войти</Button>}
      <div className="grid grid-cols-12 gap-4 @min-[680px]:gap-6">
        <section className="surface col-span-12 flex min-w-0 flex-col gap-4 p-4 @min-[480px]:p-6 @min-[680px]:col-span-6">
          <h2 className="section-title flex items-center gap-2"><Film aria-hidden="true" className="size-5 shrink-0 text-brand" />Новая комната</h2>
          <div className="flex-1">
            <p className="page-description">Выберите полностью скачанное видео. После создания комнаты вы сможете пригласить друзей по ссылке.</p>
            {!selectedPath && <Button variant="link" onClick={() => navigate("/library")}>Добавить видео в библиотеку</Button>}
          </div>
          <div className="space-y-2">
            <label htmlFor="create-video" className="block text-sm font-medium">Видео из библиотеки</label>
            <RoomVideoSelect videos={videos} value={selectedPath} onSelect={setSelection} disabled={creating} />
          </div>
          <Button disabled={!selectedPath || creating} onClick={createRoom}>
            {creating ? <Loader2 aria-hidden="true" className="size-4 animate-spin" /> : <Play aria-hidden="true" className="size-4" />}
            {creating ? "Создаём комнату…" : "Создать комнату"}
          </Button>
        </section>
        <form onSubmit={joinRoom} className="surface col-span-12 flex min-w-0 flex-col gap-4 p-4 @min-[480px]:p-6 @min-[680px]:col-span-6">
          <h2 className="section-title flex items-center gap-2"><Link aria-hidden="true" className="size-5 shrink-0 text-brand" />Вход по приглашению</h2>
          <p className="page-description flex-1">Если просмотр уже начался, видео откроется на том же моменте, что и у друзей.</p>
          <div className="space-y-2">
            <label htmlFor="join-room" className="block text-sm font-medium">Ссылка или код комнаты</label>
            <Input id="join-room" autoComplete="off" placeholder="Вставьте ссылку или код" value={joinInput} onChange={event => setJoinInput(event.target.value)} />
          </div>
          <Button type="submit" variant="outline" disabled={!joinInput.trim() || creating}><Users aria-hidden="true" className="size-4" />Войти в комнату</Button>
        </form>
      </div>
      <p className="text-sm leading-relaxed text-content-muted">После перезапуска сервера комнаты и чаты исчезнут. Видео останутся в библиотеке.</p>
    </div>
  );

  if (!hub || hub.id !== roomId || connection === "error") return (
    <div ref={pageRef} className="surface mx-auto flex max-w-lg flex-col items-center gap-4 p-6 text-center sm:mt-16 sm:p-8">
      {connection === "error" ? <WifiOff aria-hidden="true" className="size-8 text-destructive" /> : <Loader2 aria-hidden="true" className="size-8 animate-spin text-brand" />}
      <h1 className="page-title">{connection === "error" ? "Не удалось войти в комнату" : "Входим в комнату…"}</h1>
      <p role={error ? "alert" : "status"} className="page-description max-w-full [overflow-wrap:anywhere]">{error || "Подключаемся и проверяем позицию просмотра."}</p>
      <div className="flex flex-wrap justify-center gap-2">
        {connection === "error" && <Button onClick={() => setReconnectKey(value => value + 1)}>Повторить</Button>}
        <Button variant="secondary" onClick={onLeave}><LogOut aria-hidden="true" className="size-4" />Выйти из комнаты</Button>
        {signInRequired && <Button variant="outline" onClick={async () => { await logout(); navigate("/auth", { state: { from: `/watch-together?hub=${encodeURIComponent(roomId)}` } }); }}>Войти</Button>}
      </div>
    </div>
  );

  return (
    <div ref={pageRef} className="@container min-w-0 space-y-4">
      <header className="flex flex-col gap-4 @min-[680px]:flex-row @min-[680px]:items-center">
        <div className="min-w-0 flex-1">
          <h1 className="page-title line-clamp-2 [overflow-wrap:anywhere]" title={getVideoTitle(hub.videoPath)}>{getVideoTitle(hub.videoPath)}</h1>
          <p className="page-description mt-1">Смотрим вместе · <span className="break-all tabular-nums">{roomId}</span></p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" className="grow @min-[680px]:grow-0" onClick={copyInvite} aria-live="polite">
            {copied ? <Check aria-hidden="true" className="size-4 text-success" /> : <Copy aria-hidden="true" className="size-4" />}
            {copied ? "Скопировано" : "Пригласить"}
          </Button>
          <Button variant="ghost" className="text-destructive hover:bg-destructive/5 hover:text-destructive" aria-label="Выйти из комнаты" onClick={onLeave}>
            <LogOut aria-hidden="true" className="size-4" /><span>Выйти<span className="hidden @min-[480px]:inline"> из комнаты</span></span>
          </Button>
        </div>
      </header>
      {connection !== "connected" && <div role="status" className="flex flex-wrap items-center gap-2 rounded-xl border border-warning/30 bg-warning/5 p-4 text-sm text-warning">
        <WifiOff aria-hidden="true" className="size-4 shrink-0" />
        <p className="min-w-0 flex-1 basis-48">Соединение потеряно. Плеер на паузе до восстановления связи.</p>
        <Button variant="outline" onClick={() => setReconnectKey(value => value + 1)}>Подключиться снова</Button>
      </div>}
      {notice && <p role="status" className="page-description rounded-xl bg-panel p-4 [overflow-wrap:anywhere]">{notice}</p>}
      <RoomPlayer key={`${hub.videoPath}:${mediaRetry}`} videoRef={videoRef} src={sourceMatches ? playbackUrl : ""} title={getVideoTitle(hub.videoPath)} kind={sourceMatches ? playbackKind : "idle"} loading={!sourceMatches || !playbackUrl} preparation={sourceMatches ? playbackPreparation : null} error={sourceMatches ? playerError : ""}
        onRetry={retryMedia} localActionsRef={localActionsRef} sharedControlsAllowed={canControl}
        initialVolume={localAudio.volume} initialMuted={localAudio.muted} onLocalAudioChange={onLocalAudioChange}
        {...trackProps}
        audioTracks={metadata.details?.audioTracks} subtitleTracks={metadata.details?.subtitleTracks}
        selectedAudioIndex={audioIndex ?? metadata.details?.audioTracks.find(track => track.isDefault)?.index ?? metadata.details?.audioTracks[0]?.index ?? null} selectedSubtitleIndex={subtitleIndex}
        sharedPlayback={sharedPlayback} onReadiness={onReadiness} onProgress={recordProgress}
        onCommand={sendCommand} onReady={applyPlayback} controlsDisabled={connection !== "connected" || commandPending} />
      {trackError && <div role="status" className="flex flex-wrap items-center gap-2 rounded-xl border border-destructive/30 bg-destructive/5 p-4 text-sm">
        <p className="min-w-0 flex-1 basis-48 [overflow-wrap:anywhere]">{trackError}</p>
        <Button variant="outline" onClick={retryMedia}>Повторить смену дорожки</Button>
      </div>}
      {metadata.error && <div role="status" className="flex flex-wrap items-center gap-2 text-sm text-content-muted">
        <p className="min-w-0 flex-1 basis-48 [overflow-wrap:anywhere]">Не удалось загрузить список дорожек. {metadata.error}</p>
        <Button variant="outline" onClick={metadata.retry}>Повторить</Button>
      </div>}
      <RoomLobby members={hub.members} status={hub.status} basePositionSec={hub.basePositionSec} ownerId={hub.ownerId} waitForEveryone={hub.waitForEveryone}
        userId={user?.id} canControl={canControl} pending={commandPending} connected={connection === "connected"} localStatus={localStatus} preparation={playbackPreparation} canPrepare={!!playbackUrl && !playerError} onPrepare={prepareLocalPlayer} onStart={startForEveryone} onRetry={retryMedia} />
      <div className="grid min-w-0 grid-cols-12 gap-4">
        <section aria-labelledby="room-controls-title" className="surface col-span-12 min-w-0 space-y-4 p-4 @min-[480px]:p-6 @min-[880px]:col-span-7">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="room-controls-title" className="section-title">Общее управление</h2>
            <span className={`inline-flex items-center gap-2 text-sm ${connection === "connected" ? "text-success" : "text-warning"}`}>
              <Wifi aria-hidden="true" className="size-4" />{connection === "connected" ? "Соединение активно" : "Восстанавливаем связь"}
            </span>
          </div>
          <div className="space-y-2">
            {hub.ownerId === user?.id ? (
              <>
                <label htmlFor="room-control-mode" className="block text-sm font-medium">Кто управляет просмотром</label>
                <Select id="room-control-mode" value={hub.controlMode} disabled={connection !== "connected" || commandPending} onChange={event => void sendCommand({ action: "set_control_mode", controlMode: event.target.value as HubSnapshot["controlMode"] })}>
                  <option value="everyone">Все участники</option>
                  <option value="host">Только организатор</option>
                </Select>
              </>
            ) : <p className="text-sm font-medium">{hub.controlMode === "host" ? "Просмотром управляет только организатор" : "Просмотром управляют все участники"}</p>}
            <p className="page-description">Фильм, пауза, перемотка и скорость общие. Звук, дорожки и полный экран каждый настраивает у себя.</p>
          </div>
          <div className="text-sm">
            {hub.ownerId === user?.id ? (
              <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 font-medium">
                <input type="checkbox" aria-label="Ждать всех участников" className="size-4 shrink-0" checked={hub.waitForEveryone} disabled={connection !== "connected" || commandPending} onChange={event => void sendCommand({ action: "set_wait_for_everyone", waitForEveryone: event.target.checked })} />
                Ждать всех участников
              </label>
            ) : <p className="mb-2 font-medium">{hub.waitForEveryone ? "Ждём всех участников" : "Ожидание отключено"} · меняет организатор</p>}
            <p className="page-description">{hub.waitForEveryone ? "При буферизации сеанс ставится на паузу. Зрители без связи не задерживают остальных." : "Пока один зритель догружает видео, остальные продолжают смотреть."}</p>
          </div>
          <div className="flex flex-col gap-2 border-t border-divider pt-4 @min-[560px]:flex-row">
            <label htmlFor="room-video" className="sr-only">Выбрать фильм для всех</label>
            <RoomVideoSelect videos={videos} currentPath={hub.videoPath} value={selection || hub.videoPath} onSelect={setSelection}
              disabled={!canControl || connection !== "connected" || commandPending} />
            <Button variant="secondary" disabled={!canControl || !selection || selection === hub.videoPath || connection !== "connected" || commandPending} onClick={() => void sendCommand({ action: "video", videoPath: selection, currentTime: 0, playing: false })}>
              Сменить фильм для всех
            </Button>
          </div>
          {nextEpisode && canControl && <div className="flex flex-col gap-2 text-sm @min-[560px]:flex-row @min-[560px]:items-center">
            <span className="min-w-0 flex-1 truncate text-content-muted" title={nextEpisode.path}>Далее · {getVideoTitle(nextEpisode.path)}</span>
            <Button variant="outline" disabled={connection !== "connected" || commandPending}
              onClick={() => void sendCommand({ action: "video", videoPath: nextEpisode.path, currentTime: 0, playing: false })}>
              <SkipForward aria-hidden="true" className="size-4" />Следующая серия для всех
            </Button>
          </div>}
          <div className="relative">
            <Link aria-hidden="true" className="pointer-events-none absolute top-3.5 left-4 size-4 text-content-muted" />
            <label htmlFor="invite-link" className="sr-only">Ссылка-приглашение</label>
            <Input id="invite-link" ref={inviteRef} className="pl-10" readOnly value={inviteLink} onFocus={event => event.currentTarget.select()} />
          </div>
          <details ref={diagnosticsRef} onToggle={updateDiagnostics} className="border-t border-divider pt-2 text-sm">
            <summary className="focus-ring min-h-11 cursor-pointer rounded-lg py-3 font-medium">Диагностика моего плеера</summary>
            <p className="page-description tabular-nums">{readinessLabels[localStatus]} · буфер {diagnostics.buffer} с · {diagnostics.calibrated ? `задержка ${diagnostics.latency} мс` : "измеряем задержку"}{diagnostics.lag > 1 ? ` · отставание ${diagnostics.lag} с` : ""}</p>
            <Button variant="outline" className="mt-4" disabled={connection !== "connected" || commandPending} onClick={resync}><RefreshCw aria-hidden="true" className="size-4" />Синхронизировать мой плеер</Button>
          </details>
        </section>
        <RoomChat key={`${roomId}:${user?.id}`} roomId={roomId} userId={user?.id} messages={hub.messages} visible={visible} connected={connection === "connected"} draft={chatDraft} onSend={sendChat} onUnreadChange={setUnreadCount} />
      </div>
    </div>
  );
});
