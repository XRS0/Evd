export class WatchRequestError extends Error {
  constructor(message: string, readonly status = 0) {
    super(message);
    this.name = "WatchRequestError";
  }
}

// The deadline includes reading the response body, not only receiving headers.
export async function watchRequest<T>(url: string, signal: AbortSignal, init: RequestInit = {}, timeoutMs = 10000): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) controller.abort();
  const deadline = window.setTimeout(abort, timeoutMs);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal, credentials: "include", cache: "no-store" });
    if (!response.ok) {
      const detail = (await response.text()).trim();
      throw new WatchRequestError(response.status === 404
        ? "Комнаты больше нет. Попросите новое приглашение или создайте комнату."
        : response.status === 401
          ? "Сеанс истёк. Войдите снова, чтобы вернуться в комнату."
          : detail || "Запрос не выполнен. Попробуйте ещё раз.", response.status);
    }
    return response.status === 204 ? undefined as T : await response.json() as T;
  } catch (failure) {
    if (signal.aborted || failure instanceof WatchRequestError) throw failure;
    throw new WatchRequestError(controller.signal.aborted
      ? "Сервер не ответил вовремя. Проверьте соединение и повторите попытку."
      : "Не удалось подключиться к комнате. Проверьте соединение.");
  } finally {
    window.clearTimeout(deadline);
    signal.removeEventListener("abort", abort);
  }
}

export type WatchClock = {
  samples: { at: number; rtt: number; offset: number }[];
  offset: number | null;
  latencyMs: number;
};

export function sampleWatchClock(clock: WatchClock, sent: number, received: number, serverTimestampMs: number) {
  const rtt = received - sent;
  if (!Number.isFinite(serverTimestampMs) || rtt < 0 || rtt > 5000) return;
  clock.samples = clock.samples.filter(sample => received - sample.at < 120000).slice(-7);
  clock.samples.push({ at: received, rtt, offset: serverTimestampMs - (sent + received) / 2 });
  const best = clock.samples.reduce((a, b) => a.rtt < b.rtt ? a : b);
  clock.offset = best.offset;
  clock.latencyMs = Math.round(rtt);
}

export function bufferedAhead(video: Pick<HTMLVideoElement, "currentTime" | "buffered">, position = video.currentTime) {
  const ranges = video.buffered;
  for (let index = 0; index < ranges.length; index++) {
    if (ranges.start(index) <= position + 0.05) {
      const end = ranges.end(index);
      if (end >= position) return end - position;
    }
  }
  return 0;
}

type PlaybackState = Pick<import("./watchRoom").RoomSnapshot,
  "basePositionSec" | "currentTime" | "status" | "playbackRate" | "serverTimestampMs">;

export function roomTime(state: PlaybackState, now: number, receivedAt: number, offset: number | null) {
  if (state.status !== "playing") return state.basePositionSec;
  const anchor = offset === null ? state.currentTime : state.basePositionSec;
  const elapsed = offset === null ? now - receivedAt : now + offset - state.serverTimestampMs;
  return anchor + Math.max(0, elapsed) / 1000 * state.playbackRate;
}

export const TARGET_TOLERANCE_SEC = 0.35;

// A fresh subscription, a seek or a new local track gets a fixed target.
// Following a moving target during a slow download can starve the decoder.
export class PlaybackSync {
  private alignment: { target: number | null; attempts: number } | null = null;
  private lastSeek = -Infinity;
  private jumpedOutsideBuffer = false;
  private missedTarget = false;

  realign() {
    this.alignment = { target: null, attempts: 0 };
    this.jumpedOutsideBuffer = false;
    this.missedTarget = false;
  }

  get aligning() { return this.alignment !== null; }
  get failed() { return this.missedTarget; }

  // Return false while a seek owns the element. The caller handles autoplay.
  apply(
    video: Pick<HTMLVideoElement, "duration" | "currentTime" | "readyState" | "seeking" | "playbackRate" | "paused" | "pause" | "preservesPitch" | "buffered">,
    state: PlaybackState, roomPosition: number, now: number, ready: boolean,
  ) {
    if (video.seeking) return false;
    const end = Number.isFinite(video.duration) ? video.duration : Infinity;
    const position = Math.max(0, Math.min(end, roomPosition));
    // A rejected play can advance the local video without changing the room version.
    // Reuse the bounded seek attempts and preserve a failed alignment for manual retry.
    if (state.status !== "playing" && !this.alignment && !this.missedTarget
      && Math.abs(video.currentTime - position) > TARGET_TOLERANCE_SEC) {
      this.realign();
    }
    const alignment = this.alignment;
    if (alignment) {
      alignment.target = Math.min(end, alignment.target ?? position);
      const error = Math.abs(video.currentTime - alignment.target);
      if (error > (alignment.attempts ? TARGET_TOLERANCE_SEC : 0.12) && alignment.attempts < 2) {
        if (alignment.attempts && (video.readyState < 2 || now - this.lastSeek < 1000)) return false;
        alignment.attempts++;
        if (!video.paused) video.pause();
        video.currentTime = alignment.target;
        this.lastSeek = now;
        return false;
      }
      this.alignment = null;
      // Surface a persistent decoder miss with a local retry instead of an
      // indefinite loading message. During playback normal drift control takes over.
      this.missedTarget = state.status !== "playing" && error > TARGET_TOLERANCE_SEC;
    }

    let rate = state.playbackRate;
    if (state.status !== "playing") {
      if (!video.paused) video.pause();
      if (Math.abs(video.currentTime - position) <= TARGET_TOLERANCE_SEC) this.missedTarget = false;
    } else if (video.readyState >= 3) {
      this.missedTarget = false;
      const drift = position - video.currentTime;
      const distance = Math.abs(drift);
      if (distance <= 0.12) this.jumpedOutsideBuffer = false;
      if (distance > 1.5 && ready && now - this.lastSeek >= 8000) {
        const ahead = bufferedAhead(video, position);
        const buffered = ahead > 0 && ahead >= Math.min(1.5 * rate, end - position);
        // Allow one range request across a large gap. Until caught up, only
        // seek again into data we already have, even on a very slow link.
        if (buffered || (!this.jumpedOutsideBuffer && distance > 3)) {
          if (!buffered) this.jumpedOutsideBuffer = true;
          video.currentTime = position;
          this.lastSeek = now;
          return false;
        }
      }
      if (distance > 0.12) rate *= 1 + Math.max(-0.05, Math.min(0.05, drift * 0.1));
    }
    if (Math.abs(video.playbackRate - rate) > 0.001) video.playbackRate = rate;
    if (!video.preservesPitch) video.preservesPitch = true;
    return state.status === "playing";
  }
}

// A viewer becomes away after 20s. Changes are reported immediately, with
// two opportunities to renew an unchanged status inside the server lease.
export const READINESS_INTERVAL_MS = 8000;
