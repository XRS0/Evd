import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Clock3 } from "lucide-react";
import { clamp, formatTime, parsePlayerTime, readBuffered, seekBounds, type TimeRange } from "../lib/playerTime";

type TimelineProps = {
  mediaRef: React.RefObject<HTMLVideoElement | null>;
  jumpButtonRef: React.RefObject<HTMLButtonElement | null>;
  jumpOpen: boolean;
  onJump: () => void;
  visible: boolean;
  disabled: boolean;
  live: boolean;
  status: string;
  onSeek: (time: number) => void;
  onSeekableChange: (seekable: boolean) => void;
  onDraggingChange: (dragging: boolean) => void;
  children: React.ReactNode;
};

export function PlayerTimeline({ mediaRef, jumpButtonRef, jumpOpen, onJump, visible, disabled, live, status, onSeek, onSeekableChange, onDraggingChange, children }: TimelineProps) {
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(Number.NaN);
  const [bounds, setBounds] = useState<TimeRange>({ start: 0, end: 0 });
  const [buffered, setBuffered] = useState<TimeRange[]>([]);
  const dragging = useRef(false);
  const [dragTime, setDragTime] = useState<number | null>(null);
  const [preview, setPreview] = useState<number | null>(null);

  // Hidden controls need no paint updates. The parent still records progress
  // and reports readiness to the room independently of the visible timeline.
  useLayoutEffect(() => {
    if (!visible) return;
    const video = mediaRef.current;
    if (!video) { onSeekableChange(false); return; }
    const updateBounds = () => {
      const next = seekBounds(video);
      setBounds(prev => prev.start === next.start && prev.end === next.end ? prev : next);
      onSeekableChange(next.end > next.start);
    };
    const updateTime = () => {
      setCurrentTime(Number.isFinite(video.currentTime) ? video.currentTime : 0);
      if (!Number.isFinite(video.duration)) updateBounds();
    };
    const refresh = () => {
      updateTime();
      setDuration(video.duration);
      if (Number.isFinite(video.duration)) updateBounds();
      const ranges = video.buffered;
      setBuffered(prev => readBuffered(ranges, prev));
    };
    const events = ["loadedmetadata", "durationchange", "progress", "canplay", "seeked"];
    refresh();
    video.addEventListener("timeupdate", updateTime);
    video.addEventListener("seeking", updateTime);
    for (const event of events) video.addEventListener(event, refresh);
    return () => {
      video.removeEventListener("timeupdate", updateTime);
      video.removeEventListener("seeking", updateTime);
      for (const event of events) video.removeEventListener(event, refresh);
    };
  }, [mediaRef, visible, onSeekableChange]);

  const span = bounds.end - bounds.start;
  const seekDisabled = disabled || span <= 0;
  const time = dragTime ?? currentTime;
  const percent = (value: number) => span > 0 ? clamp((value - bounds.start) / span * 100, 0, 100) : 0;
  const hint = dragTime ?? preview;

  // Commit one command per drag, including when the pointer leaves the track.
  const finishDrag = (value?: number) => {
    if (!dragging.current) return;
    dragging.current = false;
    onDraggingChange(false);
    setDragTime(null);
    setPreview(null);
    if (!seekDisabled && value !== undefined) onSeek(value);
  };

  useEffect(() => {
    if (seekDisabled || !visible) {
      dragging.current = false;
      setDragTime(null);
      setPreview(null);
      onDraggingChange(false);
    }
    return () => { if (dragging.current) onDraggingChange(false); };
  }, [seekDisabled, visible, onDraggingChange]);

  return <>
    <div className="flex items-center justify-between gap-2 text-xs font-medium tabular-nums text-white/85">
      <button type="button" ref={jumpButtonRef} onClick={onJump} disabled={seekDisabled}
        aria-label={`Перейти ко времени, ${formatTime(time)} из ${formatTime(duration)}`} aria-haspopup="dialog" aria-expanded={jumpOpen}
        title="Перейти ко времени" className="flex h-10 shrink-0 items-center gap-1.5 rounded-lg px-1 hover:enabled:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400">
        <Clock3 aria-hidden className="size-3.5 text-white/70" />
        <span>{formatTime(time)}</span><span className="text-white/50">/</span>
        <span className="text-white/75">{live && !Number.isFinite(duration) ? "ПОТОК" : formatTime(duration)}</span>
      </button>
      <span className="hidden text-right text-white/75 sm:inline">{dragTime !== null ? "Отпустите для перемотки" : status}</span>
      {children}
    </div>
    <div className="group relative flex h-9 items-center">
      {hint !== null && !seekDisabled && <span aria-hidden className="pointer-events-none absolute bottom-8 z-10 -translate-x-1/2 rounded-lg bg-black/95 px-2.5 py-1.5 text-xs font-medium tabular-nums text-white shadow-lg ring-1 ring-white/20"
        style={{ left: `clamp(2.75rem, ${percent(hint)}%, 100% - 2.75rem)` }}>{formatTime(hint)}</span>}
      <div aria-hidden className="pointer-events-none absolute inset-x-1.5 h-1.5 overflow-hidden rounded-full bg-white/25 group-hover:h-2">
        {buffered.map((range, index) => <span key={index} className="absolute h-full bg-white/40"
          style={{ left: `${percent(range.start)}%`, width: `${percent(range.end) - percent(range.start)}%` }} />)}
        <span className="absolute inset-y-0 left-0 bg-blue-500" style={{ width: `${percent(time)}%` }} />
      </div>
      <input type="range" aria-label="Перемотка видео" aria-valuetext={`${formatTime(time)}${Number.isFinite(duration) ? ` из ${formatTime(duration)}` : ""}`}
        min={bounds.start} max={span > 0 ? bounds.end : bounds.start + 1} step={0.1} value={clamp(time, bounds.start, bounds.end)} disabled={seekDisabled}
        onPointerMove={event => {
          if (dragging.current || seekDisabled || event.pointerType !== "mouse") return;
          const { left, width } = event.currentTarget.getBoundingClientRect();
          setPreview(bounds.start + span * clamp((event.clientX - left - 7) / Math.max(1, width - 14), 0, 1));
        }}
        onPointerLeave={() => setPreview(null)}
        onPointerDown={event => {
          if (seekDisabled || !event.isPrimary || event.button !== 0) return;
          dragging.current = true;
          onDraggingChange(true);
          setDragTime(event.currentTarget.valueAsNumber);
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onChange={event => {
          const value = event.currentTarget.valueAsNumber;
          if (dragging.current) setDragTime(value);
          else onSeek(value);
        }}
        onPointerUp={event => finishDrag(event.currentTarget.valueAsNumber)}
        onPointerCancel={() => finishDrag()} onLostPointerCapture={() => finishDrag()}
        onBlur={event => finishDrag(event.currentTarget.valueAsNumber)}
        className="relative m-0 h-full w-full cursor-pointer touch-none appearance-none bg-transparent accent-blue-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 disabled:cursor-not-allowed disabled:opacity-40 [&::-moz-range-thumb]:size-3.5 [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border-0 [&::-moz-range-thumb]:bg-white [&::-moz-range-track]:bg-transparent [&::-webkit-slider-runnable-track]:h-1 [&::-webkit-slider-runnable-track]:bg-transparent [&::-webkit-slider-thumb]:-mt-[5px] [&::-webkit-slider-thumb]:size-3.5 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-white" />
    </div>
  </>;
}

export function PlayerJumpForm({ video, disabled, onSeek }: { video: HTMLVideoElement; disabled: boolean; onSeek: (time: number) => void }) {
  const [error, setError] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => { inputRef.current?.select(); }, []);

  return <form onSubmit={event => {
    event.preventDefault();
    if (disabled) return;
    const target = parsePlayerTime(inputRef.current?.value ?? "");
    const bounds = seekBounds(video);
    if (target === null || target < bounds.start || target > bounds.end) {
      setError(`Введите время от ${formatTime(bounds.start)} до ${formatTime(bounds.end)}.`);
      inputRef.current?.focus();
      return;
    }
    onSeek(target);
  }}>
    <div className="flex gap-2">
      <input ref={inputRef} autoFocus type="text" aria-label="Время перехода" aria-invalid={!!error}
        defaultValue={formatTime(video.currentTime)} onChange={() => setError("")} maxLength={14}
        className="h-11 min-w-0 flex-1 rounded-lg border border-white/30 bg-black/25 px-3 text-base tabular-nums text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400" />
      <button type="submit" disabled={disabled} className="h-11 rounded-lg bg-white px-4 font-semibold text-slate-950 hover:bg-blue-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 disabled:opacity-50">Перейти</button>
    </div>
    <p className="mt-2 text-xs leading-relaxed text-white/75">Введите время в секундах или в формате 12:45, 1:12:45.</p>
    {error && <p role="alert" className="mt-2 text-xs text-amber-300">{error}</p>}
  </form>;
}
