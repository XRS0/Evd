import React, { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, Loader2, Maximize, Minimize, Pause, PictureInPicture2, Play, RotateCcw, RotateCw, Settings, Volume1, Volume2, VolumeX, X } from "lucide-react";
import { useTvScreen } from "./TvScreen";
import { PlayerJumpForm, PlayerTimeline } from "./PlayerTimeline";
import { clamp, seekBounds } from "../lib/playerTime";
import type { AudioTrack, SubtitleTrack } from "../lib/media";
import type { PreparationStatus } from "../lib/prepareVideoSource";

export type PlaybackCommand =
  | { action: "play" | "pause" }
  | { action: "seek"; currentTime: number }
  | { action: "change_rate"; playbackRate: number }
  | { action: "ended"; currentTime: number };

export type MediaReadiness = {
  status: "loading" | "buffering" | "ready" | "blocked" | "error";
};
export type VideoPlayerActions = { prepare: () => void };

interface VideoPlayerProps {
  src: string;
  title: string;
  kind: "idle" | "direct" | "vod" | "live";
  loading?: boolean;
  preparation?: PreparationStatus | null;
  error?: string;
  onRetry: () => void;
  onPlayOriginal?: () => void;
  videoRef?: React.RefObject<HTMLVideoElement | null>;
  onCommand?: (command: PlaybackCommand) => void;
  onReady?: (video: HTMLVideoElement) => void;
  onProgress?: (video: HTMLVideoElement) => void;
  onBlockedChange?: (blocked: boolean) => void;
  onReadiness?: (state: MediaReadiness) => void;
  sharedPlayback?: { status: "playing" | "paused" | "buffering" | "ended"; playbackRate: number };
  controlsDisabled?: boolean;
  initialTime?: number;
  sharedControlsAllowed?: boolean;
  initialVolume?: number;
  initialMuted?: boolean;
  onLocalAudioChange?: (audio: { volume: number; muted: boolean }) => void;
  localActionsRef?: React.RefObject<VideoPlayerActions | null>;
  audioTracks?: AudioTrack[];
  subtitleTracks?: SubtitleTrack[];
  selectedAudioIndex?: number | null;
  selectedSubtitleIndex?: number | null;
  onAudioTrackChange?: (index: number) => void;
  onSubtitleTrackChange?: (index: number | null) => void;
  subtitleTrack?: { src: string; label: string; srclang: string };
}

type SafariVideo = HTMLVideoElement & {
  webkitEnterFullscreen?: () => void;
  webkitExitFullscreen?: () => void;
  webkitDisplayingFullscreen?: boolean;
  webkitSupportsPresentationMode?: (mode: string) => boolean;
  webkitSetPresentationMode?: (mode: string) => void;
  webkitPresentationMode?: string;
};
type SafariElement = HTMLDivElement & { webkitRequestFullscreen?: () => void };
type SafariDocument = Document & { webkitFullscreenElement?: Element; webkitExitFullscreen?: () => void };

const buttonClass = "flex h-11 min-w-11 shrink-0 items-center justify-center rounded-lg text-white/85 transition hover:bg-white/15 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 disabled:cursor-not-allowed disabled:opacity-35";
const rates = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
const selectClass = "h-11 min-w-0 flex-1 rounded-lg border border-white/25 bg-[#151b29] px-2 text-sm text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 disabled:opacity-50";

function trackName(language: string, position: number) {
  const label = language?.trim();
  return label && label.toLowerCase() !== "und" ? label : `Дорожка ${position + 1}`;
}

function mediaError(video: HTMLVideoElement) {
  switch (video.error?.code) {
    case 2: return "Загрузка видео прервалась. Проверьте подключение и попробуйте снова.";
    case 3: return "Браузер не смог декодировать видео. Попробуйте другой браузер или файл.";
    case 4: return "Браузер не поддерживает этот формат видео или потока.";
    default: return "Не удалось загрузить видео. Попробуйте ещё раз.";
  }
}

// Keep local preferences and the current position while a selected rendition
// replaces the media element. Source lifecycle state resets on loadstart.
export function VideoPlayer(props: VideoPlayerProps) {
  return <PlayerSurface {...props} />;
}

function PlayerSurface({ src, title, kind, loading = false, preparation = null, error = "", onRetry, onPlayOriginal, videoRef, onCommand, onReady, onProgress, onReadiness, onBlockedChange, sharedPlayback, controlsDisabled = false, sharedControlsAllowed = true, initialTime = 0, initialVolume = 0.8, initialMuted = false, onLocalAudioChange, localActionsRef, audioTracks = [], subtitleTracks = [], selectedAudioIndex, selectedSubtitleIndex, onAudioTrackChange, onSubtitleTrackChange, subtitleTrack }: VideoPlayerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mediaRef = useRef<HTMLVideoElement | null>(null);
  const hideTimer = useRef<number | undefined>(undefined);
  const bufferTimer = useRef<number | undefined>(undefined);
  const endedSent = useRef(false);
  const resumeApplied = useRef(false);
  const preservedPosition = useRef<number | null>(null);
  const resumeAfterReplacement = useRef(false);
  const playbackIntentRef = useRef(false);
  const activeSrcRef = useRef(src);
  activeSrcRef.current = src;
  const isCurrentMedia = useCallback((video: HTMLVideoElement) => mediaRef.current === video && video.isConnected && video.getAttribute("src") === activeSrcRef.current, []);
  const localAudio = useRef({ volume: clamp(initialVolume, 0, 1), muted: initialMuted });
  const warmingUp = useRef(false);
  const textTrackRef = useRef<HTMLTrackElement | null>(null);
  const originalCueLines = useRef(new WeakMap<VTTCue, VTTCue["line"]>());
  const settingsButtonRef = useRef<HTMLButtonElement>(null);
  const jumpButtonRef = useRef<HTMLButtonElement>(null);
  const touchToWake = useRef(false);
  const localRate = useRef(1);
  const readinessRef = useRef<MediaReadiness["status"]>("loading");
  const starvationRef = useRef<number | null>(null);
  const prefillRef = useRef(true);
  const sharedStatusRef = useRef(sharedPlayback?.status);
  const [readinessStatus, setReadinessStatus] = useState<MediaReadiness["status"]>("loading");
  const [playing, setPlaying] = useState(false);
  const [ended, setEnded] = useState(false);
  const [ready, setReady] = useState(false);
  const [buffering, setBuffering] = useState(false);
  const [seekable, setSeekable] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [volume, setVolume] = useState(localAudio.current.volume);
  const [muted, setMuted] = useState(localAudio.current.muted);
  const [rate, setRate] = useState(1);
  const [showControls, setShowControls] = useState(true);
  const [focused, setFocused] = useState(false);
  const [hoveringControls, setHoveringControls] = useState(false);
  const [panel, setPanel] = useState<"settings" | "jump" | null>(null);
  const [blocked, setBlocked] = useState(false);
  useEffect(() => { onBlockedChange?.(blocked); }, [blocked, onBlockedChange]);
  const [failure, setFailure] = useState("");
  const [notice, setNotice] = useState("");
  const tv = useTvScreen();
  const cast = tv?.playing && !sharedPlayback ? tv : null;
  const [localFullscreen, setFullscreen] = useState(false);
  const fullscreen = localFullscreen || !!cast?.native;
  const castActive = !!cast;
  useEffect(() => {
    if (castActive) containerRef.current?.focus({ preventScroll: true });
  }, [castActive]);
  const [canFullscreen, setCanFullscreen] = useState(false);
  const [canPip, setCanPip] = useState(false);
  const [inPip, setInPip] = useState(false);
  const fatalError = error || ((!src || loading) ? preparation?.error : "") || failure;
  const globalControlsDisabled = controlsDisabled || !sharedControlsAllowed;
  const busy = loading || (!!src && !ready);
  const serverPreparing = preparation?.phase === "checking" || preparation?.phase === "queued" || preparation?.phase === "converting" || preparation?.phase === "finalizing";
  const waitingForViewers = sharedPlayback?.status === "buffering";
  const wantsPlayback = sharedPlayback ? sharedPlayback.status === "playing" || waitingForViewers : playing;
  const localPreparationNeeded = waitingForViewers && readinessStatus !== "ready";
  const finished = sharedPlayback ? sharedPlayback.status === "ended" : ended;
  const displayedRate = sharedPlayback?.playbackRate ?? rate;
  const keepControls = !playing || focused || hoveringControls || dragging || panel !== null || blocked || busy || buffering || !!fatalError;
  const keepControlsRef = useRef(keepControls);
  keepControlsRef.current = keepControls;
  sharedStatusRef.current = sharedPlayback?.status;
  const controlsVisibleRef = useRef(showControls);
  controlsVisibleRef.current = showControls;
  const placeSubtitles = useCallback(() => {
    const track = textTrackRef.current?.track;
    const cues = track?.activeCues;
    if (!track || !cues) return;
    let changed = false;
    for (const cue of Array.from(cues)) {
      if (!(cue instanceof VTTCue)) continue;
      if (!originalCueLines.current.has(cue)) {
        if (cue.line !== "auto") continue;
        originalCueLines.current.set(cue, cue.line);
      }
      const line = controlsVisibleRef.current ? -7 : originalCueLines.current.get(cue)!;
      if (cue.line !== line) { cue.line = line; changed = true; }
    }
    // Chromium otherwise retains the old cue box until playback advances.
    if (changed) { track.mode = "hidden"; track.mode = "showing"; }
  }, []);

  const wakeControls = useCallback(() => {
    setShowControls(true);
    window.clearTimeout(hideTimer.current);
    if (keepControlsRef.current) return;
    hideTimer.current = window.setTimeout(() => {
      if (!keepControlsRef.current) setShowControls(false);
    }, 2800);
  }, []);

  const clearBuffering = useCallback(() => {
    window.clearTimeout(bufferTimer.current);
    bufferTimer.current = undefined;
    setBuffering(false);
  }, []);

  const attachVideo = useCallback((video: HTMLVideoElement | null) => {
    const previous = mediaRef.current;
    if (previous && previous !== video && !sharedStatusRef.current) {
      if (Number.isFinite(previous.currentTime) && previous.currentTime > 0) preservedPosition.current = previous.currentTime;
      // Removing a media node can already mark it paused. Preserve the user's
      // last intent, not the teardown state of the retiring source.
      resumeAfterReplacement.current = playbackIntentRef.current && !previous.ended;
    }
    mediaRef.current = video;
    if (videoRef) videoRef.current = video;
    if (video) {
      video.volume = localAudio.current.volume;
      video.muted = localAudio.current.muted;
      if (!sharedStatusRef.current) {
        video.defaultPlaybackRate = localRate.current;
        video.playbackRate = localRate.current;
      }
    }
  }, [videoRef]);

  useEffect(() => {
    localAudio.current = { volume: clamp(initialVolume, 0, 1), muted: initialMuted };
    const video = mediaRef.current;
    if (video) { video.volume = localAudio.current.volume; video.muted = initialMuted; }
    setVolume(localAudio.current.volume);
    setMuted(initialMuted);
  }, [initialVolume, initialMuted]);

  useEffect(() => {
    const track = textTrackRef.current?.track;
    if (track) { track.mode = "showing"; track.addEventListener("cuechange", placeSubtitles); placeSubtitles(); }
    return () => { if (track) { track.mode = "disabled"; track.removeEventListener("cuechange", placeSubtitles); } };
  }, [subtitleTrack?.src, src, placeSubtitles]);

  useEffect(() => { placeSubtitles(); }, [showControls, placeSubtitles]);

  useEffect(() => {
    if (!onReadiness) return;
    const report = () => {
      const video = mediaRef.current;
      let status: MediaReadiness["status"];
      if (fatalError || video?.error) status = "error";
      else if (blocked) status = "blocked";
      else if (!video || loading || video.readyState < 1) {
        status = "loading";
        prefillRef.current = true;
        starvationRef.current = null;
      } else if (video.ended) {
        status = "ready";
      } else if (video.seeking || video.readyState < 3) {
        const now = performance.now();
        starvationRef.current ??= now;
        // A brief decoder/seek delay is not a reason to stop everybody.
        if (prefillRef.current || now - starvationRef.current >= 650) {
          prefillRef.current = true;
          status = "buffering";
        } else status = readinessRef.current === "ready" ? "ready" : "loading";
      } else {
        starvationRef.current = null;
        prefillRef.current = false;
        status = "ready";
      }
      if (readinessRef.current !== status) {
        readinessRef.current = status;
        setReadinessStatus(status);
      }
      // The room samples the buffer when reporting. Keep every tick for drift correction.
      onReadiness({ status });
    };
    report();
    const timer = window.setInterval(report, 500);
    return () => window.clearInterval(timer);
  }, [onReadiness, src, loading, fatalError, blocked, sharedPlayback?.status, sharedPlayback?.playbackRate]);

  useEffect(() => {
    if (!sharedPlayback) return;
    if (globalControlsDisabled) { endedSent.current = false; return; }
    const video = mediaRef.current;
    // Finishing during a shared wait or an in-flight command must not lose the end event.
    if (sharedPlayback.status === "playing" && video?.ended && !endedSent.current) {
      endedSent.current = true;
      onCommand?.({ action: "ended", currentTime: video.currentTime });
    }
  }, [sharedPlayback?.status, globalControlsDisabled, ended, onCommand]);

  useEffect(() => {
    wakeControls();
  }, [keepControls, wakeControls]);

  useEffect(() => {
    const video = mediaRef.current as SafariVideo | null;
    const container = containerRef.current as SafariElement | null;
    const doc = document as SafariDocument;
    const playbackBlocked = () => { setBlocked(true); wakeControls(); };
    const syncFullscreen = () => setFullscreen(document.fullscreenElement === container ||
      doc.webkitFullscreenElement === container || !!video?.webkitDisplayingFullscreen);
    syncFullscreen();
    const syncPip = () => setInPip(!!video && (document.pictureInPictureElement === video || video.webkitPresentationMode === "picture-in-picture"));
    syncPip();
    setCanFullscreen(!!(container?.requestFullscreen || container?.webkitRequestFullscreen || video?.webkitEnterFullscreen));
    setCanPip(!!video && ((!!document.pictureInPictureEnabled && typeof video.requestPictureInPicture === "function" && !video.disablePictureInPicture) || !!video.webkitSupportsPresentationMode?.("picture-in-picture")));
    video?.addEventListener("playbackblocked", playbackBlocked);
    video?.addEventListener("webkitbeginfullscreen", syncFullscreen);
    video?.addEventListener("webkitendfullscreen", syncFullscreen);
    video?.addEventListener("enterpictureinpicture", syncPip);
    video?.addEventListener("leavepictureinpicture", syncPip);
    video?.addEventListener("webkitpresentationmodechanged", syncPip);
    document.addEventListener("fullscreenchange", syncFullscreen);
    document.addEventListener("webkitfullscreenchange", syncFullscreen);
    return () => {
      video?.removeEventListener("playbackblocked", playbackBlocked);
      video?.removeEventListener("webkitbeginfullscreen", syncFullscreen);
      video?.removeEventListener("webkitendfullscreen", syncFullscreen);
      video?.removeEventListener("enterpictureinpicture", syncPip);
      video?.removeEventListener("leavepictureinpicture", syncPip);
      video?.removeEventListener("webkitpresentationmodechanged", syncPip);
      document.removeEventListener("fullscreenchange", syncFullscreen);
      document.removeEventListener("webkitfullscreenchange", syncFullscreen);
      window.clearTimeout(hideTimer.current);
      window.clearTimeout(bufferTimer.current);
    };
  }, [wakeControls, src]);

  const markReady = (video: HTMLVideoElement) => {
    if (!isCurrentMedia(video)) return;
    if (!sharedPlayback && !resumeApplied.current && video.readyState >= 1) {
      const target = preservedPosition.current ?? initialTime;
      const replacing = preservedPosition.current !== null;
      if (target > 0 && Number.isFinite(target) && Number.isFinite(video.duration) && (replacing || video.duration - target > Math.max(10, video.duration * 0.02)) && kind !== "live") {
        try {
          video.currentTime = clamp(target, 0, video.duration);
          resumeApplied.current = true;
          preservedPosition.current = null;
        } catch {
          // Retry the initial seek when canplay arrives.
        }
      } else {
        resumeApplied.current = true;
      }
    }
    setReady(video.readyState >= 3);
    if (video.readyState >= 3) clearBuffering();
    // Let the room align the new source as soon as it can seek. Restoring the
    // old track's local position first would start a second range request.
    if (video.readyState >= (sharedPlayback ? 1 : 3)) onReady?.(video);
    if (resumeAfterReplacement.current && !sharedPlayback && video.readyState >= 3) {
      resumeAfterReplacement.current = false;
      startPlay(false);
    }
  };

  const startPlay = (broadcast: boolean) => {
    const video = mediaRef.current;
    if (!video) return;
    playbackIntentRef.current = true;
    setNotice("");
    setBlocked(false);
    // Call play before any await to retain the click's user activation on Safari.
    const pending = video.play();
    if (broadcast) onCommand?.({ action: "play" });
    void pending.catch((reason: unknown) => {
      if (mediaRef.current !== video || !video.isConnected) return;
      const name = reason instanceof DOMException || reason instanceof Error ? reason.name : "";
      if (name === "AbortError") return;
      if (name === "NotAllowedError") setBlocked(true);
      else setFailure(reason instanceof Error ? reason.message : "Не удалось запустить видео. Попробуйте ещё раз.");
      wakeControls();
    });
  };

  const preparePlayback = useCallback(() => {
    const video = mediaRef.current;
    if (!video) return;
    setNotice("");
    setBlocked(false);
    warmingUp.current = true;
    video.muted = true;
    void video.play().then(() => {
      if (mediaRef.current !== video || !video.isConnected) return;
      if (sharedStatusRef.current && sharedStatusRef.current !== "playing") video.pause();
    }).catch((reason: unknown) => {
      if (mediaRef.current !== video || !video.isConnected) return;
      const name = reason instanceof DOMException || reason instanceof Error ? reason.name : "";
      if (name !== "AbortError") {
        if (name === "NotAllowedError") setBlocked(true);
        else setFailure(reason instanceof Error ? reason.message : "Не удалось подготовить видео. Попробуйте ещё раз.");
        wakeControls();
      }
    }).finally(() => {
      if (mediaRef.current === video && video.isConnected) video.muted = localAudio.current.muted;
      warmingUp.current = false;
    });
    cast?.maximize();
  }, [wakeControls, cast]);

  useEffect(() => {
    if (!localActionsRef) return;
    localActionsRef.current = { prepare: preparePlayback };
    return () => { localActionsRef.current = null; };
  }, [localActionsRef, preparePlayback]);

  const closePanel = () => {
    const trigger = panel === "jump" ? jumpButtonRef.current : settingsButtonRef.current;
    setPanel(null);
    if (trigger && !trigger.disabled) trigger.focus({ preventScroll: true });
    else containerRef.current?.focus({ preventScroll: true });
  };

  useEffect(() => {
    if (!panel) return;
    const dismissOutside = (event: Event) => {
      const target = event.target as HTMLElement;
      if (!containerRef.current?.contains(target) || (event.type === "focusin" && !target.closest('[role="dialog"]'))) setPanel(null);
    };
    document.addEventListener("pointerdown", dismissOutside);
    document.addEventListener("focusin", dismissOutside);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside);
      document.removeEventListener("focusin", dismissOutside);
    };
  }, [panel]);

  const seek = (value: number) => {
    const video = mediaRef.current;
    if (!video || fatalError || globalControlsDisabled || !Number.isFinite(value)) return;
    const limits = seekBounds(video);
    if (limits.end <= limits.start) return;
    const next = clamp(value, limits.start, limits.end);
    try {
      // The room applies an accepted seek once, from its authoritative snapshot.
      if (!sharedPlayback || !onCommand) {
        video.currentTime = next;
        setEnded(false);
      }
      onCommand?.({ action: "seek", currentTime: next });
    } catch {
      setNotice("Перемотка на этот участок пока недоступна.");
    }
    wakeControls();
  };

  const togglePlay = () => {
    const video = mediaRef.current;
    if (!video || fatalError) return;
    if (localPreparationNeeded || blocked) {
      preparePlayback();
      wakeControls();
      return;
    }
    if (globalControlsDisabled) return;
    if (!wantsPlayback || finished) {
      if (finished || video.ended) {
        video.currentTime = seekBounds(video).start;
        setEnded(false);
      }
      startPlay(true);
    } else {
      playbackIntentRef.current = false;
      video.pause();
      onCommand?.({ action: "pause" });
    }
    wakeControls();
  };

  const syncAudio = (video: HTMLVideoElement) => {
    if (localAudio.current.volume === video.volume && localAudio.current.muted === video.muted) return;
    localAudio.current = { volume: video.volume, muted: video.muted };
    setVolume(video.volume);
    setMuted(video.muted);
    onLocalAudioChange?.(localAudio.current);
  };

  const setMediaVolume = (value: number) => {
    const video = mediaRef.current;
    if (!video) return;
    video.volume = clamp(value, 0, 1);
    video.muted = value === 0;
    syncAudio(video);
  };

  const toggleMute = () => {
    const video = mediaRef.current;
    if (!video) return;
    if (video.muted || video.volume === 0) {
      if (video.volume === 0) video.volume = 0.8;
      video.muted = false;
    } else video.muted = true;
    syncAudio(video);
  };

  const changeRate = (speed: number) => {
    const video = mediaRef.current;
    if (!video || globalControlsDisabled || fatalError || !rates.includes(speed)) return;
    if (!sharedPlayback || !onCommand) {
      video.playbackRate = speed;
      localRate.current = speed;
      setRate(speed);
    }
    onCommand?.({ action: "change_rate", playbackRate: speed });
  };

  const toggleFullscreen = async () => {
    const container = containerRef.current as SafariElement | null;
    if (cast && !localFullscreen && (cast.native || container?.requestFullscreen || container?.webkitRequestFullscreen)) {
      if (cast.native) cast.exit();
      else cast.maximize();
      return;
    }
    const video = mediaRef.current as SafariVideo | null;
    const doc = document as SafariDocument;
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else if (doc.webkitFullscreenElement && doc.webkitExitFullscreen) doc.webkitExitFullscreen();
      else if (video?.webkitDisplayingFullscreen && video.webkitExitFullscreen) video.webkitExitFullscreen();
      else if (container?.requestFullscreen) await container.requestFullscreen();
      else if (container?.webkitRequestFullscreen) container.webkitRequestFullscreen();
      else if (video?.webkitEnterFullscreen) video.webkitEnterFullscreen();
    } catch {
      setNotice("Не удалось развернуть видео на весь экран. Повторите после загрузки.");
    }
  };

  const togglePip = async () => {
    const video = mediaRef.current as SafariVideo | null;
    if (!video) return;
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else if (video.webkitPresentationMode === "picture-in-picture") video.webkitSetPresentationMode?.("inline");
      else if (document.pictureInPictureEnabled && video.requestPictureInPicture) await video.requestPictureInPicture();
      else video.webkitSetPresentationMode?.("picture-in-picture");
    } catch {
      setNotice("Режим «Картинка в картинке» пока недоступен. Запустите видео и попробуйте снова.");
    }
  };

  const handleKeyboard = (event: React.KeyboardEvent<HTMLDivElement>) => {
    wakeControls();
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target as HTMLElement;
    if (event.key === "Escape" && panel) {
      event.preventDefault();
      closePanel();
      return;
    }
    if (panel || target.closest("input, textarea, select, [contenteditable], [role='textbox']")) return;
    const key = event.code.startsWith("Key") ? event.code.slice(3).toLowerCase() : event.key.toLowerCase();
    if (key === " " && target.closest("button, a")) return;
    const video = mediaRef.current;
    if (key === "f" && !event.repeat && canFullscreen) {
      event.preventDefault();
      void toggleFullscreen();
      return;
    }
    if (!video) return;
    if (key === " " || key === "k") {
      event.preventDefault();
      if (!event.repeat) togglePlay();
      return;
    }
    if (key === "arrowleft" || key === "j") seek(video.currentTime - 10);
    else if (key === "arrowright" || key === "l") seek(video.currentTime + 10);
    else if (/^[0-9]$/.test(key) && !event.repeat) {
      const { start, end } = seekBounds(video);
      seek(start + (end - start) * Number(key) / 10);
    }
    else if (key === "arrowup") setMediaVolume(video.volume + 0.05);
    else if (key === "arrowdown") setMediaVolume(video.volume - 0.05);
    else if (key === "m" && !event.repeat) toggleMute();
    else return;
    event.preventDefault();
  };

  const waitForData = () => {
    window.clearTimeout(bufferTimer.current);
    bufferTimer.current = window.setTimeout(() => {
      if (mediaRef.current && !mediaRef.current.paused && mediaRef.current.readyState < 3) setBuffering(true);
    }, 650);
  };

  const mediaDisabled = !src || globalControlsDisabled || !!fatalError;
  const localPlayAllowed = !!src && !fatalError && (localPreparationNeeded || blocked);
  const seekDisabled = mediaDisabled || !seekable;
  const playLabel = localPreparationNeeded || blocked ? "Подготовить на этом устройстве" : finished ? "Смотреть снова" : wantsPlayback ? "Пауза" : "Воспроизвести";
  const preparationLabel = preparation?.phase === "queued" ? "В очереди на сервере" : preparation?.phase === "converting" ? "Преобразуем видео на сервере" : preparation?.phase === "finalizing" ? "Завершаем файл на сервере" : preparation?.phase === "checking" ? "Проверяем совместимость" : "Загружаем видео на устройство";
  const estimate = preparation?.etaSeconds;
  const etaLabel = estimate !== null && estimate !== undefined ? estimate < 60 ? "меньше минуты" : estimate < 3600 ? `около ${Math.ceil(estimate / 60)} мин` : `около ${Math.ceil(estimate / 3600)} ч` : null;
  const VolumeIcon = muted || volume === 0 ? VolumeX : volume < 0.5 ? Volume1 : Volume2;
  const subtitlePosition = subtitleTrack ? subtitleTracks.findIndex(track => track.index === selectedSubtitleIndex) : -1;
  const subtitleLabel = subtitlePosition < 0 ? subtitleTrack?.label
    : subtitleTracks[subtitlePosition].title || trackName(subtitleTracks[subtitlePosition].language, subtitlePosition);
  const volumePercent = `${muted ? 0 : Math.round(volume * 100)}%`;
  const volumeSlider = <input type="range" aria-label="Громкость" min={0} max={1} step={0.05} value={muted ? 0 : volume}
    aria-valuetext={volumePercent} disabled={!src} onChange={event => setMediaVolume(event.currentTarget.valueAsNumber)}
    className="h-10 w-20 min-w-0 cursor-pointer accent-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 sm:h-11 sm:w-24" />;

  return (
    <div ref={containerRef} data-player-surface tabIndex={0} role="region" aria-label={`Плеер «${title || "Видео"}»`} onKeyDown={handleKeyboard}
      onPointerMove={event => { if (event.pointerType === "mouse") wakeControls(); }}
      onPointerDown={() => { setFocused(false); wakeControls(); }}
      onFocusCapture={event => { setFocused((!cast || event.target !== event.currentTarget) && event.target.matches(":focus-visible")); wakeControls(); }}
      onBlurCapture={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false); }}
      className={`relative isolate w-full overflow-hidden bg-[#080b12] text-white ring-1 ring-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 ${!showControls ? "cursor-none" : ""} ${fullscreen ? "h-full" : "aspect-video min-h-[270px] rounded-2xl sm:min-h-[340px] sm:rounded-3xl"}`}>
      <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_top,_#17233e_0%,_#080b12_65%)]" />
      {src && <video key={src} ref={attachVideo} src={src} playsInline preload={sharedPlayback ? "auto" : "metadata"} aria-label={title} className="absolute inset-0 h-full w-full object-contain"
        onLoadStart={(event) => {
          if (!isCurrentMedia(event.currentTarget)) return;
          setFailure(""); setReady(false); setPlaying(false); setEnded(false); setBlocked(false);
          resumeApplied.current = false;
          clearBuffering();
          prefillRef.current = true; starvationRef.current = null; endedSent.current = false;
        }}
        onLoadedMetadata={(event) => markReady(event.currentTarget)} onCanPlay={(event) => markReady(event.currentTarget)}
        onTimeUpdate={(event) => { if (!isCurrentMedia(event.currentTarget)) return; onProgress?.(event.currentTarget); }}
        onPlay={(event) => { if (!isCurrentMedia(event.currentTarget)) return; playbackIntentRef.current = true; endedSent.current = false; setEnded(false); setPlaying(true); }}
        onPlaying={(event) => { if (!isCurrentMedia(event.currentTarget)) return; setPlaying(true); setBlocked(false); clearBuffering(); }}
        onPause={(event) => { if (!isCurrentMedia(event.currentTarget)) return; playbackIntentRef.current = false; setPlaying(false); clearBuffering(); }}
        onWaiting={(event) => { if (isCurrentMedia(event.currentTarget)) waitForData(); }} onStalled={(event) => { if (isCurrentMedia(event.currentTarget)) waitForData(); }}
        onSeeking={(event) => { if (isCurrentMedia(event.currentTarget) && !event.currentTarget.paused) waitForData(); }}
        onSeeked={(event) => { if (!isCurrentMedia(event.currentTarget)) return; setEnded(event.currentTarget.ended); if (event.currentTarget.readyState >= 3) clearBuffering(); onProgress?.(event.currentTarget); }}
        onVolumeChange={(event) => {
          const video = event.currentTarget;
          if (!isCurrentMedia(video) || warmingUp.current) return;
          syncAudio(video);
        }}
        onRateChange={(event) => {
          if (!sharedPlayback && isCurrentMedia(event.currentTarget)) {
            localRate.current = event.currentTarget.playbackRate;
            setRate(localRate.current);
          }
        }}
        onError={(event) => { if (!isCurrentMedia(event.currentTarget)) return; playbackIntentRef.current = false; setFailure(mediaError(event.currentTarget)); setPlaying(false); clearBuffering(); }}
        onEnded={(event) => {
          if (!isCurrentMedia(event.currentTarget)) return;
          playbackIntentRef.current = false;
          setEnded(true); setPlaying(false); clearBuffering();
          if (!endedSent.current && !globalControlsDisabled && (!sharedPlayback || sharedPlayback.status === "playing")) {
            endedSent.current = true;
            onCommand?.({ action: "ended", currentTime: Number.isFinite(event.currentTarget.currentTime) ? event.currentTarget.currentTime : 0 });
          }
          onProgress?.(event.currentTarget);
        }}>
        {subtitleTrack && <track key={subtitleTrack.src} ref={textTrackRef} kind="subtitles" src={subtitleTrack.src} label={subtitleLabel} srcLang={subtitleTrack.srclang} default
          onLoad={(event) => { event.currentTarget.track.mode = "showing"; placeSubtitles(); }}
          onError={() => setNotice("Не удалось загрузить субтитры. Выберите другую дорожку или повторите выбор.")} />}
      </video>}

      <div aria-hidden="true" className="absolute inset-0"
        onPointerDown={event => { touchToWake.current = event.pointerType === "touch" && !showControls; }}
        onClick={() => { if (!touchToWake.current) togglePlay(); touchToWake.current = false; }} />
      <div className={`pointer-events-none absolute inset-x-0 top-0 bg-gradient-to-b from-black/65 to-transparent px-4 pb-12 pt-4 transition-opacity sm:px-6 ${showControls ? "opacity-100" : "opacity-0"}`}>
        <p className={`truncate text-xs font-medium text-white/65 ${cast ? "pr-12" : ""}`}>{title || "Ваш кинозал"}</p>
      </div>
      {cast && !fullscreen && <button type="button" onClick={cast.exit} aria-label="Свернуть плеер" title="Свернуть плеер (Esc)"
        className={`${buttonClass} absolute right-3 top-1 ${showControls ? "" : "pointer-events-none opacity-0 focus:opacity-100"}`}>
        <X className="size-5" />
      </button>}
      {!!src && !loading && serverPreparing && !fatalError && <div role="status" className="pointer-events-none absolute left-4 right-4 top-12 flex max-w-lg items-start gap-2 rounded-lg bg-black/85 px-3 py-2 text-xs leading-relaxed text-white sm:right-auto">
        <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-blue-400" />
        <p>{preparationLabel}{preparation?.progress !== null && preparation?.progress !== undefined ? ` · ${Math.floor(preparation.progress)}%` : ""}{preparation && preparation.elapsedSeconds >= 20 && preparation.speed !== null ? ` · ≈ ${preparation.speed < 0.1 ? "<0.1" : preparation.speed.toFixed(1)}×` : ""}{preparation && preparation.elapsedSeconds >= 20 && etaLabel ? ` · осталось ${etaLabel}` : ""}<span className="block text-white/75">Текущий источник остаётся доступен до смены дорожки.</span></p>
      </div>}
      {!!src && !loading && preparation?.phase === "error" && !fatalError && <div role="status" className="absolute left-4 right-4 top-12 max-w-lg rounded-lg bg-black/90 px-3 py-2 text-xs leading-relaxed text-white sm:right-auto">
        <p className="font-medium">Не удалось сменить дорожку</p><p className="text-white/80">{preparation.error || "Выберите другую дорожку или повторите подготовку."} Текущий источник остаётся доступен.</p>
        <button type="button" onClick={onRetry} className="mt-1 min-h-9 rounded-lg px-2 font-semibold text-blue-300 hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400">Повторить подготовку</button>
      </div>}

      {!fatalError && !blocked && (busy || buffering || waitingForViewers || !src) && <div role="status" className={`absolute inset-x-4 top-10 flex flex-col items-center justify-center-safe gap-2 overflow-y-auto py-2 text-center ${src ? "bottom-32 sm:bottom-36" : "bottom-16"}`}>
        {busy || loading || buffering || waitingForViewers ? <Loader2 className="h-8 w-8 animate-spin text-blue-400" /> : <Play className="h-8 w-8 text-white/35" />}
        <p className="text-sm font-medium">{buffering || (waitingForViewers && readinessStatus === "buffering") ? "Буферизация на этом устройстве…" : loading ? preparationLabel : busy ? "Загрузка видео на устройство…" : waitingForViewers ? "Ожидание готовности участников…" : "Видео не выбрано"}</p>
        {loading && preparation?.progress !== null && preparation?.progress !== undefined && <div className="flex items-center gap-3 text-xs tabular-nums text-white/80"><div role="progressbar" aria-label={preparationLabel} aria-valuemin={0} aria-valuemax={100} aria-valuenow={preparation.progress} className="h-1.5 w-40 overflow-hidden rounded-full bg-white/15"><span className="block h-full rounded-full bg-blue-400 transition-[width]" style={{ width: `${preparation.progress}%` }} /></div><span>{Math.floor(preparation.progress)}%</span></div>}
        {loading && preparation && preparation.elapsedSeconds >= 20 && preparation.phase === "converting" && <p className="max-w-sm text-xs leading-relaxed text-white/75">{preparation.speed !== null ? `Наблюдаемая скорость ≈ ${preparation.speed < 0.1 ? "<0.1" : preparation.speed.toFixed(1)}×. ` : ""}{etaLabel ? `Осталось ${etaLabel}. Оценка может измениться.` : "Оценка времени появится после стабильного прогресса."}</p>}
        {loading && preparation?.phase === "converting" && <p className="max-w-sm text-xs leading-relaxed text-white/70">Видео будет доступно после завершения подготовки. Уход со страницы не отменяет серверную задачу.</p>}
        {loading && onPlayOriginal && <button type="button" onClick={onPlayOriginal} className="pointer-events-auto inline-flex items-center gap-2 rounded-lg bg-white px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-blue-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"><Play className="h-3.5 w-3.5 fill-current" />Открыть оригинал</button>}
        {loading && onPlayOriginal && <p className="max-w-sm text-xs text-white/70">Для этого браузер должен поддерживать исходные кодеки. Подготовка продолжится на сервере.</p>}
        {localPreparationNeeded && !loading && <button type="button" onClick={preparePlayback} className="pointer-events-auto rounded-lg bg-white px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-blue-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400">Подготовить на этом устройстве</button>}
      </div>}

      {fatalError && <div role="alert" className="absolute inset-x-4 bottom-16 top-10 flex flex-col items-center justify-center-safe gap-2 overflow-y-auto text-center sm:inset-x-12">
        <AlertCircle className="h-7 w-7 shrink-0 text-amber-300" />
        <h3 className="text-base font-semibold">Не удалось воспроизвести видео</h3>
        <p className="max-w-lg shrink-0 break-words text-xs leading-relaxed text-white/80 sm:text-sm">{fatalError}</p>
        <div className="mt-1 flex flex-wrap justify-center gap-2"><button type="button" onClick={onRetry} className="flex shrink-0 items-center gap-2 rounded-lg bg-white px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-white/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"><RotateCcw className="h-3.5 w-3.5" />Повторить</button>{onPlayOriginal && <button type="button" onClick={onPlayOriginal} className="rounded-lg border border-white/30 px-4 py-2 text-xs font-semibold hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400">Открыть оригинал</button>}</div>
      </div>}

      {blocked && !fatalError && <div className="absolute inset-x-4 bottom-32 top-10 flex flex-col items-center justify-center-safe gap-3 overflow-y-auto text-center sm:bottom-36">
        <button type="button" onClick={preparePlayback} className="flex items-center gap-2 rounded-lg bg-white px-5 py-3 text-sm font-semibold text-slate-950 hover:bg-blue-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"><Play className="h-4 w-4 fill-current" />Разрешить воспроизведение</button>
        <p role="status" className="max-w-xs text-xs text-white/75">Браузеру нужно ваше нажатие. Это действие касается только вашего устройства.</p>
      </div>}

      {!wantsPlayback && ready && !busy && !fatalError && !blocked && <div className="pointer-events-none absolute inset-x-0 bottom-28 top-10 flex items-center justify-center">
        <button type="button" onClick={togglePlay} disabled={mediaDisabled && !localPlayAllowed} aria-label={playLabel} className="pointer-events-auto flex h-14 w-14 items-center justify-center rounded-full border border-white/20 bg-white/15 text-white backdrop-blur-md transition hover:scale-105 hover:bg-white/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 disabled:opacity-35 sm:h-20 sm:w-20">
          {finished ? <RotateCcw className="h-6 w-6 sm:h-8 sm:w-8" /> : <Play className="ml-1 h-6 w-6 fill-current sm:h-8 sm:w-8" />}
        </button>
      </div>}

      {notice && <div role="status" className="absolute inset-x-3 top-3 flex items-start gap-2 rounded-xl border border-white/10 bg-slate-900/95 p-3 text-xs shadow-lg sm:left-auto sm:max-w-sm">
        <span className="flex-1">{notice}</span><button type="button" onClick={() => setNotice("")} aria-label="Скрыть сообщение плеера" className="rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"><X className="h-4 w-4" /></button>
      </div>}

      <div className={`absolute inset-x-0 bottom-0 bg-gradient-to-t from-black via-black/80 to-black/50 px-2 pb-2 before:pointer-events-none before:absolute before:inset-x-0 before:bottom-full before:h-8 before:bg-gradient-to-t before:from-black/50 before:to-transparent transition-opacity duration-200 sm:px-5 sm:pb-4 ${showControls ? "opacity-100" : "pointer-events-none opacity-0"}`}
        onPointerEnter={event => { if (event.pointerType === "mouse") setHoveringControls(true); }} onPointerLeave={() => setHoveringControls(false)}>
        {!!src && !fatalError && <PlayerTimeline key={src} mediaRef={mediaRef} visible={showControls} disabled={mediaDisabled} live={kind === "live"}
          onSeek={seek} onSeekableChange={setSeekable} onDraggingChange={setDragging}
          jumpButtonRef={jumpButtonRef} jumpOpen={panel === "jump"} onJump={() => setPanel("jump")}
          status={!sharedControlsAllowed ? "Управляет ведущий · звук и дорожки доступны вам" : controlsDisabled ? "Синхронизация…" : waitingForViewers ? "Ждём зрителей…" : kind === "live" ? "Торрент загружается" : finished ? "Просмотр завершён" : ""}>
          <div className="flex min-w-0 items-center gap-1.5 px-1 sm:hidden">
            {volumeSlider}
            <span className="w-9 text-right text-[11px]">{volumePercent}</span>
          </div>
        </PlayerTimeline>}

        <div className="flex items-center justify-between">
          <div className="flex items-center sm:gap-1">
            <button type="button" onClick={togglePlay} disabled={mediaDisabled && !localPlayAllowed} aria-label={playLabel}
              title={`${playLabel} (Пробел / K)`} className={`${buttonClass} bg-white/15`}>
              {localPreparationNeeded || blocked ? <Play className="size-5 fill-current" /> : wantsPlayback ? <Pause className="size-5 fill-current" /> : finished ? <RotateCcw className="size-5" /> : <Play className="size-5 fill-current" />}
            </button>
            {[-10, 10].map(delta => {
              const back = delta < 0;
              const Icon = back ? RotateCcw : RotateCw;
              const label = back ? "На 10 секунд назад" : "На 10 секунд вперёд";
              return <button key={delta} type="button" onClick={() => seek((mediaRef.current?.currentTime ?? 0) + delta)} disabled={seekDisabled}
                aria-label={label} title={`${label} (${back ? "← / J" : "→ / L"})`} className={`${buttonClass} relative`}>
                <Icon className="size-6" strokeWidth={1.6} /><span aria-hidden className="absolute pt-px text-[9px] font-bold tabular-nums">10</span>
              </button>;
            })}
            <button type="button" onClick={toggleMute} disabled={!src} aria-label={muted || volume === 0 ? "Включить звук" : "Выключить звук"}
              title="Включить или выключить звук (M)" className={buttonClass}><VolumeIcon className="size-5" /></button>
            <div className="hidden sm:flex">{volumeSlider}</div>
          </div>
          <div className="flex shrink-0 items-center sm:gap-1">
            <button ref={settingsButtonRef} type="button" onClick={() => setPanel("settings")} aria-label="Настройки плеера" aria-haspopup="dialog" aria-expanded={panel === "settings"}
              title="Скорость, звук и субтитры" className={`${buttonClass} gap-2 sm:px-3 ${panel === "settings" ? "bg-white/15" : ""}`}>
              <span className="hidden text-sm font-semibold tabular-nums sm:inline">{displayedRate}×</span>
              <Settings className="size-5" />
            </button>
            {canPip && <div className="hidden sm:block">
              <button type="button" onClick={() => void togglePip()} disabled={!ready || !!fatalError} aria-label={inPip ? "Закрыть режим «Картинка в картинке»" : "Картинка в картинке"}
                title="Картинка в картинке" className={`${buttonClass} ${inPip ? "bg-white/15" : ""}`}><PictureInPicture2 className="size-5" /></button>
            </div>}
            {canFullscreen && <button type="button" onClick={() => void toggleFullscreen()} aria-label={fullscreen ? "Выйти из полноэкранного режима" : "На весь экран"}
              title="На весь экран (F)" className={buttonClass}>{fullscreen ? <Minimize className="size-5" /> : <Maximize className="size-5" />}</button>}
          </div>
        </div>
      </div>

      {panel && <>
        <div aria-hidden className="absolute inset-0 z-10 bg-black/20" onClick={closePanel} />
        <div role="dialog" aria-label={panel === "jump" ? "Перейти ко времени" : "Настройки плеера"}
          className={`absolute inset-x-2 bottom-2 z-20 max-h-[calc(100%_-_1rem)] overflow-y-auto overscroll-contain rounded-2xl border border-white/20 bg-[#101620] px-3 pb-3 text-sm text-white shadow-lg sm:bottom-16 sm:max-h-[calc(100%_-_5rem)] sm:w-88 sm:px-4 sm:pb-4 ${panel === "jump" ? "sm:left-5 sm:right-auto" : "sm:left-auto sm:right-5"}`}>
          <div className="mb-1 flex items-center justify-between gap-2">
            <p className="font-semibold">{panel === "jump" ? "Перейти ко времени" : "Настройки плеера"}</p>
            <button type="button" autoFocus={panel === "settings"} aria-label="Закрыть" onClick={closePanel} className={`${buttonClass} -mr-2`}><X className="size-5" /></button>
          </div>
          {panel === "jump" ? mediaRef.current && <PlayerJumpForm video={mediaRef.current} disabled={seekDisabled} onSeek={value => { closePanel(); seek(value); }} />
          : <div className="space-y-2">
            <label className="flex items-center gap-2">
              <span className="w-20 shrink-0 text-white/85">Скорость</span>
              <select aria-label="Скорость воспроизведения" value={displayedRate} disabled={mediaDisabled}
                onChange={event => changeRate(Number(event.currentTarget.value))} className={`${selectClass} tabular-nums`}>
                {rates.map(speed => <option key={speed} value={speed}>{speed}×{speed === 1 ? " · Обычная" : ""}</option>)}
              </select>
            </label>
            {!!sharedPlayback && <p className="text-xs leading-relaxed text-white/75">{!sharedControlsAllowed ? "Скорость меняет ведущий." : "Скорость общая для комнаты."} Звук и субтитры меняются только у вас.</p>}
            {audioTracks.length > 0 && onAudioTrackChange && <label className="flex items-center gap-2">
              <span className="w-20 shrink-0 text-white/85">Звук</span>
              <select aria-label="Аудиодорожка только для вас" value={selectedAudioIndex ?? audioTracks.find(track => track.isDefault)?.index ?? audioTracks[0].index}
                onChange={event => onAudioTrackChange(Number(event.currentTarget.value))} className={selectClass}>
                {audioTracks.map((track, position) => <option key={track.index} value={track.index}>{trackName(track.language, position)}{track.title ? ` · ${track.title}` : ""}{track.channels ? ` · ${track.channels} кан.` : ""}</option>)}
              </select>
            </label>}
            {subtitleTracks.length > 0 && onSubtitleTrackChange && <label className="flex items-center gap-2">
              <span className="w-20 shrink-0 text-white/85">Субтитры</span>
              <select aria-label="Субтитры только для вас" value={selectedSubtitleIndex ?? ""} onChange={event => onSubtitleTrackChange(event.currentTarget.value === "" ? null : Number(event.currentTarget.value))} className={selectClass}>
                <option value="">Выключены</option>
                {subtitleTracks.map((track, position) => <option key={track.index} value={track.index}>{trackName(track.language, position)}{track.title ? ` · ${track.title}` : ""}{track.kind === "bitmap" ? " · встраивание в видео" : ""}</option>)}
              </select>
            </label>}
            {canPip && <button type="button" onClick={() => { closePanel(); void togglePip(); }} disabled={!ready || !!fatalError}
              className={`${buttonClass} w-full gap-2 bg-white/10 sm:hidden`}><PictureInPicture2 className="size-5" />{inPip ? "Закрыть мини-плеер" : "Картинка в картинке"}</button>}
          </div>}
        </div>
      </>}
    </div>
  );
}
