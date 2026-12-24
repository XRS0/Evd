import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { useAppContext, usePlayback, useTorrents } from "../contexts/AppContext";
import { useAuth } from "../contexts/AuthContext";
import { bindPlayer, hasRemote, playbackChanged, randomKey, subscribeToRemote, type RemoteState } from "./devicePlayback";
import { useMediaDetails, type AudioTrack } from "./media";
import type { VideoItem } from "./listSnapshots";
import { clamp } from "./playerTime";
import { matchingVoice, remoteEpisodes } from "./remoteEpisodes";
import type { useImportedSeries } from "./useImportedSeries";
import { getVideoTitle } from "./utils";

const languages = typeof Intl.DisplayNames === "function" ? new Intl.DisplayNames("ru", { type: "language" }) : undefined;
function languageName(code: string) {
  if (!code || code === "und") return "";
  try {
    const name = languages?.of(code) || code;
    return name.charAt(0).toUpperCase() + name.slice(1);
  } catch { return code; }
}

function label(text: string) {
  return Array.from(text.replace(/[\p{Cc}\p{Cf}\uFFFD]/gu, " ").trim()).slice(0, 80).join("") || "Без названия";
}

export function useRemotePlayer(
  media: RefObject<HTMLVideoElement | null>, retry: number,
  tracks: AudioTrack[] | undefined, imported: ReturnType<typeof useImportedSeries>,
) {
  const account = useAuth().user!.id;
  const { activeVideo, videos, playbackKind, playVideo } = useAppContext();
  const { playerState, playbackUrl, playbackSelection, setPlaybackSelection, playbackPreparation } = usePlayback();
  const { torrents } = useTorrents();
  const [mediaId] = useState(randomKey);
  const [blocked, setBlocked] = useState(false);
  const observed = useSyncExternalStore(subscribeToRemote, hasRemote);
  const [nextEpisode, setNextEpisode] = useState<{ file: VideoItem; voice: AudioTrack }>();
  const { details, loading } = useMediaDetails(nextEpisode?.file.path);
  useEffect(() => {
    if (!nextEpisode || loading) return;
    setNextEpisode(undefined);
    const audioIndex = matchingVoice(nextEpisode.voice, details?.audioTracks ?? []);
    void playVideo(nextEpisode.file, undefined, { id: randomKey(), position: 0, audioIndex });
  }, [nextEpisode, loading, details, playVideo]);

  const live = playbackKind === "live";
  const files = useMemo(() => live || !observed ? [] : remoteEpisodes(activeVideo, videos, torrents, imported),
    [live, observed, activeVideo, videos, torrents, imported]);
  // New downloads can insert earlier episodes while a seek or episode command
  // is in flight. Never reuse an index for a different file during this playback.
  const indexes = useRef(new Map<string, number>());
  const audioTracks = useMemo(() => (tracks || []).slice(0, 128).map((track, i) => {
    const name = [languageName(track.language), track.title, track.channels ? track.channels + " кан." : ""].filter(Boolean).join(" · ");
    return { index: track.index, label: label((i + 1) + ". " + (name || "Дорожка")) };
  }), [tracks]);

  useLayoutEffect(() => {
    if (!observed || live) return;
    const video = media.current;
    const events = ["playing", "pause", "ended", "seeked", "volumechange", "loadedmetadata", "canplay", "error"];
    events.forEach(event => video?.addEventListener(event, playbackChanged));
    return () => events.forEach(event => video?.removeEventListener(event, playbackChanged));
  }, [observed, live, media, playbackUrl, retry]);

  useLayoutEffect(() => {
    if (!activeVideo || live || !observed) return;
    const episodes = files.length > 1 ? files.map(file => {
      const byPath = indexes.current;
      if (!byPath.has(file.path)) byPath.set(file.path, byPath.size);
      return { index: byPath.get(file.path)!, label: label(getVideoTitle(file.path)) };
    }) : [];
    const episodeIndex = episodes.length ? indexes.current.get(activeVideo.path) ?? null : null;
    const audioIndex = audioTracks.find(item => item.index === playbackSelection.audioIndex)?.index
      ?? tracks?.slice(0, 128).find(item => item.isDefault)?.index ?? audioTracks[0]?.index ?? null;
    const phase = playbackPreparation?.phase;
    const trackStatus = !playbackUrl ? undefined : phase === "error" ? "failed"
      : phase && !["ready", "loading"].includes(phase) ? "preparing" : undefined;
    return bindPlayer({
      account, mediaId,
      read(): RemoteState {
        const video = media.current;
        const duration = video && Number.isFinite(video.duration) ? video.duration : 0;
        const status = nextEpisode ? "loading" : playerState === "error" || video?.error ? "error" : blocked ? "blocked"
          : !video || !playbackUrl || playerState === "connecting" || !video.readyState ? "loading"
          : video.ended ? "ended" : video.paused ? "paused" : "playing";
        return {
          mediaId, title: label(getVideoTitle(activeVideo.name)), status, duration,
          position: clamp(video?.currentTime || 0, 0, duration), volume: video?.volume ?? 0, muted: video?.muted ?? false,
          audioTracks, audioIndex, episodes, episodeIndex, trackStatus,
        };
      },
      apply({ action, value }) {
        const video = media.current;
        if (action === "episode") {
          const next = files[episodes.findIndex(item => item.index === value)];
          if (!next || next.path === activeVideo.path) return;
          const voice = tracks?.find(track => track.index === playbackSelection.audioIndex);
          if (voice) setNextEpisode({ file: next, voice });
          else void playVideo(next, undefined, { id: randomKey(), position: 0 });
          return;
        }
        if (!video || !playbackUrl || video.error || playerState === "connecting") return;
        if (action === "play") {
          void video.play().catch(error => {
            if (media.current === video && error.name !== "AbortError") video.dispatchEvent(new Event("playbackblocked"));
          });
        } else if (action === "pause") video.pause();
        else if (value !== undefined && Number.isFinite(value)) {
          if (action === "seek" && Number.isFinite(video.duration)) video.currentTime = clamp(value, 0, video.duration);
          if (action === "volume") {
            video.volume = clamp(value, 0, 1);
            video.muted = video.volume === 0;
          }
          if (action === "mute") {
            if (!value && video.volume === 0) video.volume = 0.8;
            video.muted = !!value;
          }
          if (action === "audio" && audioTracks.some(item => item.index === value) && (value !== audioIndex || phase === "error")) {
            setPlaybackSelection({ ...playbackSelection, audioIndex: value });
          }
        }
      },
    });
  }, [account, mediaId, media, activeVideo, live, observed, playbackUrl, playerState, blocked, playbackPreparation?.phase,
    tracks, audioTracks, files, nextEpisode, playbackSelection, setPlaybackSelection, playVideo]);

  return setBlocked;
}
