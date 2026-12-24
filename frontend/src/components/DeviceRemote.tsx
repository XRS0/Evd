import { useEffect, useRef, useState } from "react";
import { Pause, Play, RotateCcw, RotateCw, SkipBack, SkipForward, Volume2, VolumeX } from "lucide-react";
import type { RemoteAction, RemoteState } from "../lib/devicePlayback";
import { clamp, formatTime } from "../lib/playerTime";
import { Button } from "./ui/button";

const statusText = {
  loading: "Загрузка видео…", playing: "Воспроизведение", paused: "Пауза", ended: "Просмотр завершён",
  idle: "На этом экране пока нет видео. Отправьте фильм из библиотеки или откройте его на самом устройстве.",
  blocked: "Для запуска разрешите воспроизведение на самом устройстве.",
  error: "Не удалось открыть видео. Проверьте плеер на этом устройстве.",
};

export function DeviceRemote({ targetId }: { targetId: string }) {
  const [state, setState] = useState<RemoteState>();
  const [notice, setNotice] = useState("Подключаемся к экрану…");
  useEffect(() => {
    let source: EventSource | undefined;
    let timer: number;
    const disconnect = () => {
      source?.close();
      source = undefined;
      window.clearTimeout(timer);
      setState(undefined);
    };
    const connect = () => {
      disconnect();
      if (document.hidden || !navigator.onLine) { setNotice("Ждём подключения к сети…"); return; }
      setNotice("Подключаемся к экрану…");
      const stream = new EventSource("/api/devices/watch?targetId=" + encodeURIComponent(targetId));
      source = stream;
      timer = window.setTimeout(() => setNotice("Экран не отвечает. Обновите страницу EVD на нём."), 8000);
      stream.onmessage = event => {
        if (source !== stream) return;
        const message = JSON.parse(event.data);
        window.clearTimeout(timer);
        if (message.type === "state") setState(message.state);
        if (message.type === "offline") {
          setState(undefined);
          setNotice("Экран отключён. Ждём возвращения в EVD…");
        }
      };
      stream.onerror = () => {
        if (source !== stream) return;
        setState(undefined);
        if (stream.readyState === EventSource.CLOSED) setNotice("Нет доступа к экрану. Проверьте вход в EVD.");
      };
    };
    connect();
    document.addEventListener("visibilitychange", connect);
    window.addEventListener("online", connect);
    window.addEventListener("offline", connect);
    return () => {
      disconnect();
      document.removeEventListener("visibilitychange", connect);
      window.removeEventListener("online", connect);
      window.removeEventListener("offline", connect);
    };
  }, [targetId]);

  if (!state || state.status === "idle") return <p role="status" className="page-description">{state ? statusText.idle : notice}</p>;
  return <Controls key={state.mediaId} state={state} targetId={targetId} />;
}

// Keep the thumb under the finger during incoming time updates. A drag sends
// its final value on release, keyboard and accessibility changes are coalesced.
function useSlider(value: number, commit: (value: number) => void) {
  const [preview, setPreview] = useState<number>();
  const dragging = useRef(false);
  const timer = useRef<number>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const cancel = () => {
    dragging.current = false;
    window.clearTimeout(timer.current);
    setPreview(undefined);
  };
  const submit = (next: number) => {
    cancel();
    commit(next);
  };
  return {
    value: preview ?? value,
    onPointerDown: () => { dragging.current = true; window.clearTimeout(timer.current); },
    onPointerUp: (event: React.PointerEvent<HTMLInputElement>) => {
      if (preview !== undefined) submit(event.currentTarget.valueAsNumber);
      else cancel();
    },
    onPointerCancel: cancel,
    onBlur: () => { if (dragging.current) cancel(); },
    onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
      const next = event.currentTarget.valueAsNumber;
      setPreview(next);
      window.clearTimeout(timer.current);
      if (!dragging.current) timer.current = window.setTimeout(() => submit(next), 150);
    },
  };
}

const selectClass = "focus-ring mt-2 h-12 w-full min-w-0 truncate rounded-xl border border-input bg-panel px-3 text-base font-normal text-content disabled:opacity-70";
const rangeClass = "focus-ring h-11 min-w-0 cursor-pointer touch-pan-y accent-primary disabled:opacity-50";

function Controls({ state, targetId }: { state: RemoteState; targetId: string }) {
  const [error, setError] = useState("");
  // Serialize quick taps. Dropping the media-specific component also cancels
  // any pending work, so it cannot affect another episode after a switch.
  const queue = useRef(Promise.resolve());
  const lifetime = useRef<AbortController>(null);
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);
  const deliver = async (action: RemoteAction, value?: number) => {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted) return;
    setError("");
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    const timer = window.setTimeout(() => controller.abort(), 6500);
    try {
      const response = await fetch("/api/devices/control", {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: controller.signal,
        body: JSON.stringify({ targetId, mediaId: state.mediaId, action, value }),
      });
      if (response.status === 409) setError("Видео на экране изменилось. Повторите действие.");
      else if (!response.ok) throw new Error();
    } catch { setError("Команда не доставлена. Проверьте соединение и попробуйте ещё раз."); }
    finally { window.clearTimeout(timer); signal.removeEventListener("abort", abort); }
  };
  const send = (action: RemoteAction, value?: number) => {
    queue.current = queue.current.then(() => deliver(action, value));
  };
  const lastSeek = useRef<{ target: number; at: number }>(undefined);
  const seek = (position: number) => {
    const target = clamp(position, 0, state.duration);
    lastSeek.current = { target, at: performance.now() };
    send("seek", target);
  };
  const jump = (seconds: number) => {
    const last = lastSeek.current;
    seek((last && performance.now() - last.at < 450 ? last.target : state.position) + seconds);
  };
  const position = useSlider(state.position, seek);
  const volume = useSlider(Math.round(state.volume * 100), percent => send("volume", percent / 100));
  const muted = state.muted || state.volume === 0;
  const playing = state.status === "playing";
  const ready = state.status !== "loading" && state.status !== "error";
  const canSeek = ready && state.duration > 0;
  const series = state.episodes.length > 1;
  const episode = state.episodes.findIndex(item => item.index === state.episodeIndex);
  const currentTime = formatTime(position.value);

  return <div className="grid grid-cols-12 gap-y-4 [@media(max-height:650px)]:gap-y-2">
    <div className="col-span-full min-w-0 border-t border-divider pt-4 text-center">
      <p className="line-clamp-2 text-xl font-semibold tracking-tight [overflow-wrap:anywhere]">{state.title}</p>
      <p role="status" className="mt-1 text-sm text-content-muted">{statusText[state.status]}</p>
    </div>
    <div className="col-span-full">
      <input type="range" aria-label="Позиция видео" aria-valuetext={currentTime} className={rangeClass + " w-full"}
        min={0} step={1} max={state.duration || 1} disabled={!canSeek} {...position} />
      <div className="flex justify-between text-sm tabular-nums text-content-muted">
        <span>{currentTime}</span><span>{state.duration ? formatTime(state.duration) : "--:--"}</span>
      </div>
    </div>
    <div className="col-span-full flex items-center justify-evenly">
      {series && <Button variant="ghost" size="icon" aria-label="Предыдущая серия" disabled={episode <= 0}
        onClick={() => send("episode", state.episodes[episode - 1].index)}><SkipBack className="size-5 fill-current" /></Button>}
      <Button variant="ghost" size="icon" aria-label="Назад на 10 секунд" disabled={!canSeek} className="relative" onClick={() => jump(-10)}>
        <RotateCcw className="size-8" /><span className="absolute mt-1 text-xs">10</span>
      </Button>
      <Button size="icon" className="size-14 rounded-full" aria-label={playing ? "Пауза" : "Воспроизвести"}
        disabled={!ready || state.status === "blocked"} onClick={() => send(playing ? "pause" : "play")}>
        {playing ? <Pause className="size-6 fill-current" /> : <Play className="ml-0.5 size-6 fill-current" />}
      </Button>
      <Button variant="ghost" size="icon" aria-label="Вперёд на 10 секунд" disabled={!canSeek} className="relative" onClick={() => jump(10)}>
        <RotateCw className="size-8" /><span className="absolute mt-1 text-xs">10</span>
      </Button>
      {series && <Button variant="ghost" size="icon" aria-label="Следующая серия" disabled={episode < 0 || episode === state.episodes.length - 1}
        onClick={() => send("episode", state.episodes[episode + 1].index)}><SkipForward className="size-5 fill-current" /></Button>}
    </div>
    <div className="col-span-full flex items-center gap-2 border-b border-divider pb-4">
      <Button variant="ghost" size="icon" aria-label={muted ? "Включить звук" : "Выключить звук"} disabled={!ready} onClick={() => send("mute", muted ? 0 : 1)}>
        {muted ? <VolumeX className="size-5" /> : <Volume2 className="size-5" />}
      </Button>
      <input type="range" aria-label="Громкость плеера" aria-valuetext={volume.value + "%"} className={rangeClass + " flex-1"}
        min={0} max={100} step={1} disabled={!ready} {...volume} />
      <span className="w-12 text-right text-sm tabular-nums text-content-muted">{volume.value}%</span>
    </div>
    {state.audioTracks.length > 0 && <label className="col-span-full min-w-0 text-sm font-medium">Озвучка
      <select aria-label="Озвучка" className={selectClass} value={state.audioIndex ?? ""} disabled={!ready || state.audioTracks.length < 2}
        onChange={event => send("audio", Number(event.target.value))}>
        {state.audioTracks.map(track => <option key={track.index} value={track.index}>{track.label}</option>)}
      </select>
    </label>}
    {state.trackStatus && <p className="col-span-full text-sm text-content-muted" role="status">
      {state.trackStatus === "preparing" ? "Готовим выбранную дорожку…" : "Не удалось сменить дорожку. Выберите другую озвучку."}
    </p>}
    {series && <label className="col-span-full min-w-0 text-sm font-medium">Серия
      <select aria-label="Серия" className={selectClass} value={state.episodeIndex ?? ""} onChange={event => send("episode", Number(event.target.value))}>
        {state.episodes.map(item => <option key={item.index} value={item.index}>{item.label}</option>)}
      </select>
    </label>}
    {error && <p role="alert" className="col-span-full text-sm text-destructive">{error}</p>}
  </div>;
}
