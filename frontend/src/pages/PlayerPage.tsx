import { useRemotePlayer } from "../lib/useRemotePlayer";
import { DeviceButton } from "../components/Devices";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, CheckCircle2, ChevronDown, DownloadCloud, Film, HardDrive, Keyboard, LibraryBig, Loader2, Play, Radio, Users } from "lucide-react";
import { Link } from "react-router-dom";
import { EpisodeNavigation, ImportedEpisodeNavigation } from "../components/EpisodeNavigation";
import { VideoPlayer, type PlaybackCommand } from "../components/VideoPlayer";
import { useAppContext, usePlayback, useTorrents, useWatchHistory, type HistoryEntry } from "../contexts/AppContext";
import { Button, buttonVariants } from "../components/ui/button";
import { getResumeTime, getVideoTitle } from "../lib/utils";
import { matchPlayerFile } from "../lib/playerEpisodes";
import { useImportedSeries } from "../lib/useImportedSeries";
import { formatTime } from "../lib/playerTime";
import { fileProgress } from "../lib/torrentQueue";
import { useMediaDetails } from "../lib/media";
import { useAuth } from "../contexts/AuthContext";

export function PlayerPage() {
  const { activeVideo } = useAppContext();

  const [localAudio, setLocalAudio] = useState({ volume: 0.8, muted: false });
  return activeVideo ? <ActivePlayer localAudio={localAudio} setLocalAudio={setLocalAudio} key={activeVideo.remoteId || activeVideo.path} /> : <EmptyPlayer />;
}

function EmptyPlayer() {
  const { playVideo, videos } = useAppContext();
  const { watchHistory } = useWatchHistory();
  const resume = useMemo(() => {
    const byPath = new Map(videos.map(video => [video.path, video]));
    let latest: HistoryEntry | undefined;
    for (const entry of watchHistory) {
      if ((!latest || entry.lastWatchedAt > latest.lastWatchedAt) && getResumeTime(entry) && byPath.has(entry.path)) latest = entry;
    }
    return latest && { video: byPath.get(latest.path)!, time: latest.currentTime };
  }, [videos, watchHistory]);
  return (
    <div className="mx-auto flex min-h-[60vh] max-w-2xl items-center justify-center py-8">
      <div className="surface min-w-0 flex-1 p-6 text-center sm:p-12">
        <Film aria-hidden className="mx-auto mb-4 size-9 text-brand" />
        <h1 className="page-title mb-3">{resume ? "Продолжить просмотр" : "Выберите видео"}</h1>
        {resume ? <>
          <p title={resume.video.name} className="mb-5 break-words text-base text-content-muted">{getVideoTitle(resume.video.name)}</p>
          <Button className="mb-6 tabular-nums" onClick={() => void playVideo(resume.video)}><Play className="size-4 fill-current" />Продолжить с {formatTime(resume.time)}</Button>
        </> : <p className="page-description mx-auto mb-6 max-w-sm">Откройте видео из библиотеки или выберите файл в торренте. Плеер запомнит, где вы остановились.</p>}
        <div className="flex flex-wrap justify-center gap-2">
          <Link to="/library" className={buttonVariants({ variant: resume ? "outline" : "default" })}><LibraryBig className="size-4" />В библиотеку</Link>
          <Link to="/torrents" className={buttonVariants({ variant: "outline" })}><DownloadCloud className="size-4" />Торренты</Link>
          <Link to="/watch-together" className={buttonVariants({ variant: "link" })}><Users className="size-4" />Войти в комнату</Link>
        </div>
      </div>
    </div>
  );
}

function KeyboardHelp() {
  return <details className="group border-t border-divider">
    <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 text-sm font-medium text-content-muted hover:text-content [&::-webkit-details-marker]:hidden">
      <Keyboard aria-hidden className="size-4" />Управление с клавиатуры<ChevronDown aria-hidden className="size-4 group-open:rotate-180" />
    </summary>
    <p className="mb-3 text-sm text-content-muted">Клавиши работают, когда фокус на плеере. Для точного перехода нажмите на время над шкалой.</p>
    <dl className="grid gap-x-8 gap-y-3 pb-2 text-sm sm:grid-cols-2">
      {[
        ["Пробел / K", "Воспроизведение и пауза"],
        ["← → / J L", "На 10 секунд назад или вперёд"],
        ["0 – 9", "Переход к 0–90% видео"],
        ["↑ ↓", "Громкость"],
        ["M", "Включить или выключить звук"],
        ["F", "На весь экран"],
      ].map(([keys, action]) => <div key={keys} className="flex items-center gap-3">
        <dt className="w-24 shrink-0 rounded-lg border border-divider bg-panel py-1 text-center"><kbd className="font-sans text-xs font-semibold">{keys}</kbd></dt>
        <dd className="text-content-muted">{action}</dd>
      </div>)}
    </dl>
  </details>;
}

type LocalAudio = { volume: number; muted: boolean };

function ActivePlayer({ localAudio, setLocalAudio }: { localAudio: LocalAudio; setLocalAudio: (audio: LocalAudio) => void }) {
  const { activeVideo, setActiveVideo, playbackKind, playVideo, updateWatchHistory, videos } = useAppContext();
  const {
    playbackUrl, playbackPreparation, playbackSelection, setPlaybackSelection, playerState, playerError,
    playOriginalVideo, setPlayerState, setPlayerError,
  } = usePlayback();
  const { torrents, toggleTorrentTransfer, selectTorrentFiles, reportTorrentFocus } = useTorrents();
  const { watchHistory } = useWatchHistory();
  const { user } = useAuth();
  const { details, error: detailsError, loading: detailsLoading, retry: retryDetails } = useMediaDetails(playbackKind === "live" ? undefined : activeVideo?.path);
  const personalKey = `evd:personal:${encodeURIComponent(user?.id || user?.username || "")}`;
  const subtitleKey = `${personalKey}:subtitle:${activeVideo?.path}`;
  const [selectedSubtitleIndex, setSelectedSubtitleIndex] = useState<number | null>(() => {
    try {
      const stored = localStorage.getItem(subtitleKey);
      const value: unknown = stored === null ? playbackSelection.subtitleIndex : JSON.parse(stored);
      return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
    } catch { return playbackSelection.subtitleIndex ?? null; }
  });
  const mediaRef = useRef<HTMLVideoElement | null>(null);
  const historySnapshot = useRef<HistoryEntry | null>(null);
  const lastSaved = useRef({ time: -1, duration: -1, at: 0, completed: undefined as boolean | undefined });
  const [retryCount, setRetryCount] = useState(0);
  const [finished, setFinished] = useState(false);
  const [hasStarted, setHasStarted] = useState(false);
  const remoteStarted = useRef(false);
  const [initialTime, setInitialTime] = useState(() => activeVideo?.remotePosition ?? getResumeTime(watchHistory.find(item => item.path === activeVideo?.path)));

  const match = useMemo(() => matchPlayerFile(torrents, activeVideo), [torrents, activeVideo]);
  const imported = useImportedSeries(match || playbackKind === "live" ? undefined : activeVideo?.path, videos);
  const onBlockedChange = useRemotePlayer(mediaRef, retryCount, details?.audioTracks, imported);
  const torrent = match?.torrent;
  const torrentFile = match?.file;
  const downloadPercent = torrentFile ? fileProgress(torrentFile) : null;
  const downloaded = downloadPercent === 100;

  const saveHistory = useCallback((force = false) => {
    const entry = historySnapshot.current;
    if (!entry) return;
    const now = Date.now();
    const previous = lastSaved.current;
    if ((!force && now - previous.at < 5000) || (entry.currentTime === previous.time && entry.duration === previous.duration && entry.completed === previous.completed)) return;
    lastSaved.current = { time: entry.currentTime, duration: entry.duration, at: now, completed: entry.completed };
    updateWatchHistory({ ...entry, lastWatchedAt: now });
  }, [updateWatchHistory]);

  const recordProgress = useCallback((video: HTMLVideoElement) => {
    if (!activeVideo || !Number.isFinite(video.currentTime) || !Number.isFinite(video.duration) || video.duration <= 0 || video.currentTime < 0) return;
    historySnapshot.current = {
      path: activeVideo.path,
      title: activeVideo.name,
      currentTime: Math.min(video.currentTime, video.duration),
      duration: video.duration,
      lastWatchedAt: Date.now(),
      completed: video.ended || undefined,
    };
    saveHistory();
  }, [activeVideo?.path, activeVideo?.name, saveHistory]);

  useEffect(() => {
    const video = mediaRef.current;
    if (!video) return;
    const playing = () => { setPlayerState("playing"); setHasStarted(true); setFinished(false); };
    const paused = () => { setPlayerState("ready"); recordProgress(video); saveHistory(true); };
    const waiting = () => { if (!video.paused) setPlayerState("buffering"); };
    const failed = () => setPlayerState("error");
    const ended = () => {
      setFinished(true); setPlayerState("ready"); recordProgress(video);
      if (historySnapshot.current) historySnapshot.current.completed = true;
      saveHistory(true);
    };
    const saveBeforeLeaving = () => { recordProgress(video); saveHistory(true); };
    const visibilityChanged = () => { if (document.visibilityState === "hidden") saveBeforeLeaving(); };
    video.addEventListener("playing", playing);
    video.addEventListener("pause", paused);
    video.addEventListener("waiting", waiting);
    video.addEventListener("error", failed);
    video.addEventListener("ended", ended);
    window.addEventListener("pagehide", saveBeforeLeaving);
    document.addEventListener("visibilitychange", visibilityChanged);
    return () => {
      video.removeEventListener("playing", playing);
      video.removeEventListener("pause", paused);
      video.removeEventListener("waiting", waiting);
      video.removeEventListener("error", failed);
      video.removeEventListener("ended", ended);
      window.removeEventListener("pagehide", saveBeforeLeaving);
      document.removeEventListener("visibilitychange", visibilityChanged);
      recordProgress(video);
      saveHistory(true);
    };
  }, [playbackUrl, retryCount, recordProgress, saveHistory, setPlayerState]);

  useEffect(() => {
    const torrentId = activeVideo?.torrentId;
    const fileIndex = activeVideo?.torrentFileIndex;
    if (playbackKind !== "live" || torrentId === undefined || fileIndex === undefined || downloaded || !torrentFile?.wanted) return;
    let pending = false;
    let lastPosition = -1;
    const interval = window.setInterval(() => {
      const video = mediaRef.current;
      if (pending || !video || video.ended || video.error || !Number.isFinite(video.currentTime) || !Number.isFinite(video.duration) || video.duration <= 0) return;
      const { currentTime, duration } = video;
      if (video.paused && lastPosition === currentTime) return;
      pending = true;
      void reportTorrentFocus({ torrentId, fileIndex, currentTime, duration })
        .then(() => { lastPosition = currentTime; })
        .catch(() => undefined)
        .finally(() => { pending = false; });
    }, 5000);
    return () => window.clearInterval(interval);
  }, [activeVideo?.torrentId, activeVideo?.torrentFileIndex, playbackKind, downloaded, torrentFile?.wanted, reportTorrentFocus]);

  const retry = async () => {
    if (playbackUrl && playbackPreparation?.phase === "error" && playerState !== "error") {
      setPlaybackSelection({ ...playbackSelection });
      return;
    }
    if (!activeVideo) return;
    const video = mediaRef.current;
    if (video) {
      recordProgress(video);
      saveHistory(true);
      if (Number.isFinite(video.currentTime) && video.currentTime > 0) setInitialTime(video.currentTime);
    }
    setFinished(false);
    setPlayerError("");
    try {
      await playVideo(activeVideo, activeVideo.torrentId !== undefined && torrent && torrentFile ? { torrentId: torrent.id, file: torrentFile } : undefined);
      // Direct sources can keep the same URL; remount to actually retry the request.
      setRetryCount((count) => count + 1);
    } catch (reason: unknown) {
      setPlayerError(reason instanceof Error ? reason.message : "Не удалось снова открыть видео.");
      setPlayerState("error");
    }
  };

  const playOriginal = () => {
    if (mediaRef.current && Number.isFinite(mediaRef.current.currentTime)) setInitialTime(mediaRef.current.currentTime);
    setSelectedSubtitleIndex(null);
    try { localStorage.setItem(subtitleKey, "null"); } catch { /* The local selection still changes. */ }
    if (!activeVideo) return;
    setFinished(false);
    setHasStarted(false);
    playOriginalVideo(activeVideo);
    setRetryCount((count) => count + 1);
  };

  const handleCommand = (command: PlaybackCommand) => {
    if (command.action === "ended") setFinished(true);
    if (command.action === "seek") setFinished(false);
    if (command.action === "play") { setHasStarted(true); setFinished(false); }
    if (command.action === "pause" || command.action === "ended") {
      if (mediaRef.current) recordProgress(mediaRef.current);
      saveHistory(true);
    }
  };

  if (!activeVideo) return null;
  const preparing = playerState === "connecting" || (!playbackUrl && playerState !== "error");
  const streamLabel = playbackKind === "direct" ? "Исходное видео" : playbackKind === "vod" ? "Версия для браузера" : playbackKind === "live" ? "Поток из торрента" : "Подготовка видео";
  const statusLabel = playerState === "error" ? "Ошибка воспроизведения" : preparing ? playbackPreparation?.phase === "queued" ? "В очереди" : playbackPreparation?.phase === "converting" ? "Подготовка видео" : playbackPreparation?.phase === "finalizing" ? "Завершение подготовки" : "Проверка и загрузка" : playerState === "buffering" ? "Буферизация" : playerState === "playing" ? "Воспроизведение" : finished ? "Просмотр завершён" : hasStarted ? "Пауза" : "Готово к просмотру";
  const selectedSubtitle = details?.subtitleTracks.find(track => track.index === selectedSubtitleIndex);
  const subtitleTrack = selectedSubtitle?.kind === "text" ? {
    src: `/api/media/subtitles?path=${encodeURIComponent(activeVideo.path)}&stream=${selectedSubtitle.index}`,
    label: selectedSubtitle.title || selectedSubtitle.language || `Дорожка ${selectedSubtitle.index + 1}`,
    srclang: selectedSubtitle.language || "und",
  } : undefined;
  const changeSubtitle = (index: number | null) => {
    const track = details?.subtitleTracks.find(item => item.index === index);
    setSelectedSubtitleIndex(index);
    try { localStorage.setItem(subtitleKey, JSON.stringify(index)); } catch { /* The local selection still changes. */ }
    const bitmapIndex = track?.kind === "bitmap" ? track.index : undefined;
    if (playbackSelection.subtitleIndex !== bitmapIndex) setPlaybackSelection({ audioIndex: playbackSelection.audioIndex, subtitleIndex: bitmapIndex });
  };

  const title = getVideoTitle(activeVideo.name);
  const torrentUrl = torrent ? `/torrents?id=${torrent.id}` : "/torrents";
  const backToTorrent = activeVideo.torrentId !== undefined;
  const backLabel = backToTorrent ? "Вернуться к торрентам" : "Вернуться в библиотеку";

  return (
    <div data-player-page className="mx-auto flex w-full min-w-0 flex-col gap-4 pb-6">
      <header className="flex items-center gap-3">
        <Link to={backToTorrent ? torrentUrl : "/library"} aria-label={backLabel} title={backLabel}
          className={buttonVariants({ variant: "outline", size: "icon" })}>
          <ArrowLeft className="size-5" />
        </Link>
        <div className="min-w-0 flex-1">
          <p className="page-eyebrow">Сейчас в плеере</p>
          <h1 title={activeVideo.name} className="line-clamp-2 text-base font-semibold tracking-tight text-content [overflow-wrap:anywhere] sm:text-xl">{title}</h1>
        </div>
        {playbackKind !== "live" && <DeviceButton path={activeVideo.path} videoRef={mediaRef} position={initialTime} />}
        <Link to="/watch-together" aria-label="Смотреть вместе" title="Смотреть вместе"
          className={buttonVariants({ variant: "outline", className: "min-w-11 shrink-0 px-2 sm:px-4" })}>
          <Users className="size-5 text-brand" /><span className="hidden sm:inline">Смотреть вместе</span>
        </Link>
      </header>

      <VideoPlayer key={retryCount} onBlockedChange={onBlockedChange} src={playbackUrl} title={title} kind={playbackKind} loading={preparing} preparation={playbackPreparation} error={playerError} onRetry={() => void retry()}
        onPlayOriginal={playbackKind !== "live" ? playOriginal : undefined} videoRef={mediaRef}
        initialTime={initialTime} initialVolume={localAudio.volume} initialMuted={localAudio.muted} onLocalAudioChange={setLocalAudio} onCommand={handleCommand} onProgress={recordProgress}
        audioTracks={details?.audioTracks} subtitleTracks={details?.subtitleTracks}
        selectedAudioIndex={playbackSelection.audioIndex} selectedSubtitleIndex={selectedSubtitleIndex}
        onAudioTrackChange={index => setPlaybackSelection({ ...playbackSelection, audioIndex: index })}
        onSubtitleTrackChange={changeSubtitle} subtitleTrack={subtitleTrack}
        onReady={(video) => {
          setPlayerState(video.paused ? "ready" : "playing");
          setPlayerError("");
          if (remoteStarted.current || activeVideo.remotePosition === undefined) return;
          remoteStarted.current = true;
          // Consume the request once. Returning to the player later is a normal visit.
          setActiveVideo({ ...activeVideo, remotePosition: undefined });
          if (activeVideo.remotePosition > 0 && activeVideo.remotePosition < video.duration && Math.abs(video.currentTime - activeVideo.remotePosition) > 0.1) {
            video.currentTime = activeVideo.remotePosition;
          }
          void video.play().catch(error => {
            if (mediaRef.current === video && error.name !== "AbortError") video.dispatchEvent(new Event("playbackblocked"));
          });
        }} />

      {torrent && torrentFile && torrent.files.length > 1 && <EpisodeNavigation key={torrent.id}
        torrent={torrent} current={torrentFile} playVideo={playVideo}
        selectTorrentFiles={selectTorrentFiles} toggleTorrentTransfer={toggleTorrentTransfer} />}
      {imported && <ImportedEpisodeNavigation path={activeVideo.path} series={imported} playVideo={playVideo} />}

      {playbackKind === "live" ? <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
        <div className="min-w-0 flex-1">
          <p className="font-medium tabular-nums">{downloaded ? "Файл скачан" : downloadPercent === null ? "Загрузка торрента" : `Скачано ${downloadPercent}% файла`}</p>
          <p className="mt-1 text-xs leading-relaxed text-content-muted">{downloaded ? "Откройте скачанный файл, чтобы выбрать дорожки." : "Выбор дорожек станет доступен после завершения загрузки файла."}</p>
        </div>
        {downloaded && torrent && torrentFile
          ? <Button onClick={() => void playVideo(activeVideo, { torrentId: torrent.id, file: torrentFile })}>Открыть файл</Button>
          : (!torrent || torrent.files.length < 2) && <Link to={torrentUrl} className={buttonVariants({ variant: "link", className: "px-0" })}><DownloadCloud className="size-4" />Торренты</Link>}
      </div> : detailsError ? <div role="status" className="flex flex-wrap items-center gap-3 px-1 text-xs text-content-muted"><p>Не удалось получить дорожки: {detailsError}</p><Button type="button" onClick={retryDetails} variant="link" size="sm">Повторить</Button></div> : detailsLoading ? <p role="status" className="px-1 text-xs text-content-muted">Загрузка списка дорожек…</p> : selectedSubtitleIndex !== null && details && !selectedSubtitle ? <p role="status" className="px-1 text-xs text-content-muted">Сохранённая дорожка субтитров больше недоступна. Выберите другую дорожку.</p> : null}

      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 px-1">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-content-muted">
          <span role="status" className="inline-flex items-center gap-2 font-medium text-content">
            {preparing || playerState === "buffering" ? <Loader2 className="h-3.5 w-3.5 animate-spin text-brand" /> : <span className={`h-1.5 w-1.5 rounded-full ${playerState === "error" ? "bg-destructive" : playerState === "playing" ? "bg-success" : "bg-content-muted"}`} />}
            {statusLabel}
          </span>
          <span className="inline-flex items-center gap-1.5">{playbackKind === "live" ? <Radio className="h-3.5 w-3.5" /> : <HardDrive className="h-3.5 w-3.5" />}{streamLabel}</span>
        </div>
        {torrent && torrent.files.length === 1 && !backToTorrent && <Link to={torrentUrl} className={buttonVariants({ variant: "link", className: "px-0" })}><DownloadCloud className="size-4" />Файл в торрентах</Link>}
        {playbackKind !== "live" && <span className="inline-flex items-center gap-1.5 text-xs text-content-muted"><CheckCircle2 className="size-3.5" />Позиция просмотра сохраняется автоматически</span>}
      </div>
      <KeyboardHelp />
    </div>
  );
}
