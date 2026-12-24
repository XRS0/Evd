import { useCallback, useSyncExternalStore } from "react";
import { useAuth } from "../contexts/AuthContext";
import { MediaDetailsCache } from "./mediaDetailsCache";

export type AudioTrack = {
  index: number;
  language: string;
  title: string;
  codec: string;
  channels: number;
  isDefault: boolean;
};

export type SubtitleTrack = {
  index: number;
  language: string;
  title: string;
  codec: string;
  isDefault: boolean;
  kind: "text" | "bitmap";
};

export type MediaDetails = {
  path: string;
  duration: number;
  width: number;
  height: number;
  videoCodec: string;
  audioTracks: AudioTrack[];
  subtitleTracks: SubtitleTrack[];
  thumbnailUrl: string;
};

const mediaDetailsCache = new MediaDetailsCache();

export function setMediaDetailsAccount(accountId: string): void {
  mediaDetailsCache.setAccount(accountId);
}

export function reconcileMediaDetailsSources(accountId: string, sources: readonly { path: string; size: number; modifiedAt: number }[]): void {
  mediaDetailsCache.reconcileSources(accountId, sources);
}

export function invalidateMediaDetails(accountId: string, path: string): void {
  mediaDetailsCache.invalidate(accountId, path);
}

export function useMediaDetails(path?: string): { details: MediaDetails | null; error: string; loading: boolean; retry: () => void } {
  const { user } = useAuth();
  const accountId = user?.id ?? "";
  const subscribe = useCallback((notify: () => void) => mediaDetailsCache.subscribe(accountId, path, notify), [accountId, path]);
  const getSnapshot = useCallback(() => mediaDetailsCache.getSnapshot(accountId, path), [accountId, path]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const retry = useCallback(() => mediaDetailsCache.retry(accountId, path), [accountId, path]);
  return { ...snapshot, retry };
}
