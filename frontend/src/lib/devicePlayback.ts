export type Device = { id: string; name: string };
export type RemoteAction = "play" | "pause" | "seek" | "volume" | "mute" | "audio" | "episode";
export type RemoteCommand = { mediaId: string; action: RemoteAction; value?: number };
type Choice = { index: number; label: string };
export type RemoteState = {
  status: "idle" | "loading" | "playing" | "paused" | "blocked" | "ended" | "error";
  mediaId: string; title: string; position: number; duration: number;
  volume: number; muted: boolean;
  audioIndex: number | null; audioTracks: Choice[];
  episodeIndex: number | null; episodes: Choice[];
  trackStatus?: "preparing" | "failed";
};

export function randomKey() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
}

const idle: RemoteState = {
  status: "idle", mediaId: "", title: "", position: 0, duration: 0, volume: 0, muted: false,
  audioIndex: null, audioTracks: [], episodeIndex: null, episodes: [],
};

// A single solo player can be mounted in this tab. The room player never registers.
type Player = { account: string; mediaId: string; read(): RemoteState; apply(command: RemoteCommand): void };
let player: Player | undefined;
let notify: (() => void) | undefined;

const listeners = new Set<() => void>();
export function subscribeToRemote(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function hasRemote() { return !!notify; }

export function bindPlayer(source: Player) {
  player = source;
  notify?.();
  return () => {
    if (player === source) { player = undefined; notify?.(); }
  };
}

export function playbackChanged() { notify?.(); }

export function controlPlayer(account: string, command: RemoteCommand) {
  if (!player || player.account !== account || command.mediaId !== player.mediaId) return;
  player.apply(command);
  notify?.();
}

// Serialize changes, collapse bursts from the media element and only sample
// advancing playback while a remote is open. No background polling when paused.
export function observePlayback(account: string, targetId: string, token: string) {
  let timer: number | undefined;
  let request: AbortController | undefined;
  let dirty = false;
  let stopped = false;
  let previous = "";
  const schedule = (delay = 50) => {
    if (stopped) return;
    if (request) { dirty = true; return; }
    window.clearTimeout(timer);
    timer = window.setTimeout(publish, delay);
  };
  const publish = async () => {
    const state = player?.account === account ? player.read() : idle;
    const body = JSON.stringify({ targetId, token, state });
    if (body !== previous) {
      const controller = new AbortController();
      request = controller;
      const timeout = window.setTimeout(() => controller.abort(), 5000);
      try {
        const response = await fetch("/api/devices/state", {
          method: "POST", headers: { "Content-Type": "application/json" }, body, signal: controller.signal,
        });
        if (response.ok) previous = body;
        else if ([401, 403, 404].includes(response.status)) stopped = true;
      } catch { /* Retry only the latest state. */ }
      finally { window.clearTimeout(timeout); request = undefined; }
    }
    if (dirty) { dirty = false; schedule(); }
    else if (body !== previous) schedule(2000);
    else if (state.status === "playing") schedule(1000);
  };
  notify = schedule;
  listeners.forEach(listener => listener());
  schedule(0);
  return () => {
    stopped = true;
    if (notify === schedule) {
      notify = undefined;
      listeners.forEach(listener => listener());
    }
    window.clearTimeout(timer);
    request?.abort();
  };
}
