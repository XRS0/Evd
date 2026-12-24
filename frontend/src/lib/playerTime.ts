export const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export function formatTime(seconds: number) {
  if (!Number.isFinite(seconds) || seconds < 0) return "--:--";
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const remainder = String(total % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${remainder}` : `${minutes}:${remainder}`;
}

// A bare number is seconds. Only the leading field can exceed 59.
export function parsePlayerTime(value: string) {
  const fields = value.trim().split(":");
  if (fields.length > 3 || !/^\d+$/.test(fields[0]) || fields.slice(1).some(field => !/^[0-5]?\d$/.test(field))) return null;
  const seconds = fields.reduce((time, field) => 60 * time + Number(field), 0);
  return Number.isSafeInteger(seconds) ? seconds : null;
}

export type TimeRange = { start: number; end: number };

export function seekBounds(video: Pick<HTMLVideoElement, "duration" | "seekable">): TimeRange {
  if (Number.isFinite(video.duration) && video.duration > 0) return { start: 0, end: video.duration };
  const seekable = video.seekable;
  if (seekable.length) return { start: seekable.start(0), end: seekable.end(seekable.length - 1) };
  return { start: 0, end: 0 };
}

// Reuse the last snapshot for duplicate progress/canplay events.
export function readBuffered(buffered: TimeRanges, previous: TimeRange[]): TimeRange[] {
  if (buffered.length === previous.length && previous.every(({ start, end }, i) => start === buffered.start(i) && end === buffered.end(i))) {
    return previous;
  }
  return Array.from({ length: buffered.length }, (_, i) => ({ start: buffered.start(i), end: buffered.end(i) }));
}
