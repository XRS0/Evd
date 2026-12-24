type MP4Status = { ready?: boolean; direct?: boolean; state?: string; error?: string; progress?: number };
type PreparationJob = {
  id: string; status: "queued" | "processing" | "ready" | "failed";
  phase: "queued" | "transcoding" | "finalizing" | "ready" | "failed";
  progress: number; durationSec: number; processedSec: number;
  speed: number | null; etaSeconds: number | null; url: string; error: string;
};

export type MediaSelection = { audioIndex?: number; subtitleIndex?: number };
export type PreparationStatus = {
  phase: "checking" | "queued" | "converting" | "finalizing" | "loading" | "ready" | "error";
  progress: number | null; speed: number | null; etaSeconds: number | null;
  elapsedSeconds: number; error?: string;
};
export type PreparedVideoSource = { url: string; kind: "direct" | "vod" };

function delay(signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const abort = () => { window.clearTimeout(timer); signal.removeEventListener("abort", abort); reject(signal.reason); };
    const timer = window.setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, 1200);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const percent = (value: unknown) => finite(value) ? Math.max(0, Math.min(100, value)) : null;

// The core reports time-based conversion percent, not bytes. Require a long,
// advancing observation window and use the slowest interval for a cautious ETA.
function observedEstimate(samples: Array<{ at: number; progress: number }>, now: number, duration: number | null) {
  if (samples.length < 4 || now - samples[0].at < 20) return { speed: null, etaSeconds: null };
  const intervals = samples.slice(1).map((sample, index) => sample.at - samples[index].at).sort((a, b) => a - b);
  const typicalInterval = intervals[Math.floor(intervals.length / 2)];
  const lastSample = samples[samples.length - 1];
  const sampleAge = Math.max(0, now - lastSample.at);
  // Integer percent can advance only once a minute on a long job. A normal
  // quantization gap is not a stall; several missed observed advances are.
  if (sampleAge > Math.max(12, typicalInterval * 2.5)) return { speed: null, etaSeconds: null };
  const slopes = samples.slice(1).map((sample, index) => (sample.progress - samples[index].progress) / (sample.at - samples[index].at));
  const slowest = Math.min(...slopes);
  const fastest = Math.max(...slopes);
  if (slowest <= 0 || fastest / slowest > 3) return { speed: null, etaSeconds: null };
  const rate = slowest * 0.85;
  // Count elapsed time cautiously too: no more than one expected advance is
  // credited until another real progress sample confirms processing continued.
  const elapsedCredit = Math.min(sampleAge, typicalInterval) * 0.85;
  return { speed: duration ? duration * rate / 100 : null, etaSeconds: Math.max(0, (100 - lastSample.progress) / rate - elapsedCredit) };
}

function readDuration(encodedPath: string, signal: AbortSignal, receive: (duration: number) => void) {
  const controller = new AbortController();
  const cancel = () => {
    window.clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
    controller.abort();
  };
  const timer = window.setTimeout(cancel, 5000);
  signal.addEventListener("abort", cancel, { once: true });
  void fetch(`/api/media/details?path=${encodedPath}`, { credentials: "include", signal: controller.signal })
    .then(async response => {
      if (!response.ok) return;
      const data = await response.json();
      if (!controller.signal.aborted && finite(data.duration) && data.duration > 0) receive(data.duration);
    }).catch(() => undefined).finally(cancel);
  return cancel;
}

// A caller owns cancellation; separate players never replace each other's source.
export async function prepareVideoSource(path: string, signal: AbortSignal, onStatus: (status: PreparationStatus) => void, selection: MediaSelection = {}): Promise<PreparedVideoSource> {
  const startedAt = performance.now();
  const elapsed = () => (performance.now() - startedAt) / 1000;
  const publish = (status: Omit<PreparationStatus, "elapsedSeconds">) => {
    signal.throwIfAborted();
    onStatus({ ...status, elapsedSeconds: elapsed() });
  };
  const readStatus = async <T,>(response: Response): Promise<T> => {
    if (!response.ok) throw new Error((await response.text()).trim() || "Не удалось подготовить видео");
    const data = await response.json() as T;
    signal.throwIfAborted();
    if (!data || typeof data !== "object") throw new Error("Сервер вернул неверный статус подготовки");
    return data;
  };
  try {
    publish({ phase: "checking", progress: null, speed: null, etaSeconds: null });
    if (selection.audioIndex !== undefined || selection.subtitleIndex !== undefined) {
      let job = await readStatus<PreparationJob>(await fetch("/api/media/prepare", {
        method: "POST", credentials: "include", signal, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path, ...selection }),
      }));
      for (;;) {
        if (job.status === "failed") throw new Error(job.error || "Не удалось подготовить выбранные дорожки");
        if (job.status === "ready") {
          if (!job.url) throw new Error("Сервер не вернул адрес подготовленного видео");
          publish({ phase: "loading", progress: 100, speed: null, etaSeconds: null });
          return { url: job.url, kind: "vod" };
        }
        if (!job.id) throw new Error("Сервер не вернул идентификатор подготовки");
        publish({ phase: job.phase === "queued" ? "queued" : job.phase === "finalizing" ? "finalizing" : "converting", progress: percent(job.progress), speed: finite(job.speed) && job.speed > 0 ? job.speed : null, etaSeconds: finite(job.etaSeconds) && job.etaSeconds >= 0 ? job.etaSeconds : null });
        await delay(signal);
        job = await readStatus<PreparationJob>(await fetch(`/api/media/preparations/${encodeURIComponent(job.id)}`, { credentials: "include", signal }));
      }
    }
    const encodedPath = encodeURIComponent(path);
    let duration: number | null = null;
    let cancelDuration: (() => void) | undefined;
    try {
      const samples: Array<{ at: number; progress: number }> = [];
      let status = await readStatus<MP4Status>(await fetch(`/api/mp4-start/${encodedPath}`, { method: "POST", credentials: "include", signal }));
      while (!status.ready) {
        if (status.state === "failed") throw new Error(status.error || "Конвертация не удалась. Повторите подготовку или откройте оригинал.");
        const progress = percent(status.progress);
        const now = elapsed();
        if (progress !== null && progress > 0 && progress < 100 && (!samples.length || progress > samples[samples.length - 1].progress)) {
          samples.push({ at: now, progress });
          while (samples.length > 60) samples.shift();
          // Speed needs four advancing samples. Skip the optional details
          // request on direct, cached, queued, and immediately finished jobs.
          if (samples.length === 2) {
            cancelDuration = readDuration(encodedPath, signal, value => { duration = value; });
          }
        }
        publish({ phase: progress === 100 ? "finalizing" : status.state === "queued" ? "queued" : status.state === "processing" ? "converting" : "checking", progress, ...observedEstimate(samples, now, duration) });
        await delay(signal);
        status = await readStatus<MP4Status>(await fetch(`/api/mp4-status/${encodedPath}`, { credentials: "include", signal }));
      }
      publish({ phase: "loading", progress: 100, speed: null, etaSeconds: null });
      return { url: `${status.direct === true ? "/api/stream/" : "/api/stream-mp4/"}${encodedPath}`, kind: status.direct === true ? "direct" : "vod" };
    } finally {
      cancelDuration?.();
    }
  } catch (error) {
    if (!signal.aborted) publish({ phase: "error", progress: null, speed: null, etaSeconds: null, error: error instanceof Error ? error.message : "Не удалось подготовить видео" });
    throw error;
  }
}
