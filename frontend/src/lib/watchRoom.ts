import type { MediaReadiness, PlaybackCommand } from "../components/VideoPlayer";
import type { PreparationStatus } from "./prepareVideoSource";

export type RoomMember = {
  id: string;
  username: string;
  status: MediaReadiness["status"] | "away";
  bufferedAheadSec: number;
  latencyMs: number;
};
export type RoomMessage = { id: string; userId: string; username: string; text: string; createdAt: number };
export type RoomSnapshot = {
  id: string;
  ownerId: string;
  videoPath: string;
  status: "playing" | "paused" | "ended" | "buffering";
  currentTime: number;
  basePositionSec: number;
  playbackRate: number;
  stateVersion: number;
  mediaVersion: number;
  presenceVersion: number;
  waitForEveryone: boolean;
  controlMode: "everyone" | "host";
  controlVersion: number;
  serverTimestampMs: number;
  updatedAt: number;
  members: RoomMember[];
  messages: RoomMessage[];
};
export type RoomConnection = "idle" | "connecting" | "connected" | "reconnecting" | "error";
export type RoomCommand = PlaybackCommand
  | { action: "video"; videoPath: string; currentTime: number; playing: boolean }
  | { action: "set_wait_for_everyone"; waitForEveryone: boolean }
  | { action: "set_control_mode"; controlMode: RoomSnapshot["controlMode"] };
export type RoomEvent = { type: string; hubId?: string; hub?: RoomSnapshot; viewerId?: string; members?: RoomMember[]; presenceVersion?: number };
export type RoomRuntime = {
  title: string;
  connection: RoomConnection;
  status: RoomSnapshot["status"];
  localStatus: MediaReadiness["status"];
  preparationPhase: PreparationStatus["phase"] | null;
  volume: number;
  muted: boolean;
  hasVideo: boolean;
  unreadCount: number;
};
export const EMPTY_ROOM_RUNTIME: RoomRuntime = {
  title: "", connection: "idle", status: "paused", localStatus: "loading", preparationPhase: null, volume: 0.8, muted: false, hasVideo: false, unreadCount: 0,
};
export const readinessLabels: Record<RoomMember["status"], string> = {
  loading: "Подготовка видео", buffering: "Нужен буфер", ready: "Готов к просмотру", blocked: "Нужно разрешить воспроизведение", error: "Ошибка видео", away: "Нет связи с плеером",
};
