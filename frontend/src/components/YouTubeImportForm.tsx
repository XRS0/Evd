import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Download, Loader2, RefreshCw } from "lucide-react";
import { useVideoTransfers } from "../contexts/AppContext";
import { audioLabel, importError, languageName, videoID, type YouTubeOptions, type YouTubeRequest } from "../lib/youtube";
import { formatTime } from "../lib/playerTime";
import { formatBytes } from "../lib/formatBytes";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Select } from "./ui/select";

type Props = { busy: boolean; submit: (request: YouTubeRequest) => Promise<void>; upload: () => void };

export function YouTubeImportForm({ busy, submit, upload }: Props) {
  const { youtubeDownloadJob: job, clearYouTubeDownload } = useVideoTransfers();
  const [input, setInput] = useState("");
  const [ports, setPorts] = useState<{ port: number; ports: number[] }>();
  const [port, setPort] = useState(0);
  const [options, setOptions] = useState<YouTubeOptions>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const id = videoID(input);
  const url = id ? "https://www.youtube.com/watch?v=" + id : "";

  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/settings/youtube-proxy", { cache: "no-store", signal: controller.signal })
      .then(response => response.ok ? response.json() : null)
      .then(data => { if (Array.isArray(data?.ports) && data.ports.includes(data.port)) setPorts(data); })
      .catch(() => {}); // The server default remains available.
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (job?.status === "complete") { setInput(""); setOptions(undefined); }
  }, [job?.status]);

  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      const timeout = window.setTimeout(() => controller.abort(), 51000);
      try {
        const response = await fetch("/api/youtube-downloads/options", {
          method: "POST", headers: { "Content-Type": "application/json" }, signal: controller.signal,
          body: JSON.stringify({ url, port }),
        });
        if (!response.ok) throw new Error(await importError(response));
        const data: YouTubeOptions = await response.json();
        if (!data.title || !data.qualities?.length || !Array.isArray(data.audio) || !Array.isArray(data.subtitles)) throw new Error("Не удалось прочитать варианты загрузки.");
        if (active) setOptions(data);
      } catch (reason) {
        if (active) setError(controller.signal.aborted ? "YouTube не ответил вовремя." : reason instanceof Error && !(reason instanceof TypeError) ? reason.message : "Не удалось получить данные ролика. Проверьте соединение.");
      } finally { window.clearTimeout(timeout); }
    }, 500);
    let active = true;
    return () => { active = false; window.clearTimeout(timer); controller.abort(); };
  }, [url, port, retry]);

  const reset = () => {
    clearYouTubeDownload();
    setOptions(undefined);
    setError("");
  };
  return <div className="space-y-4">
    <div className="grid grid-cols-12 gap-4">
      <label className={`col-span-full min-w-0 text-sm font-medium ${ports && ports.ports.length > 1 ? "@min-[540px]:col-span-8" : ""}`}>
        Ссылка на YouTube
        <Input id="youtube-url" autoFocus type="url" inputMode="url" autoComplete="off" className="mt-2 text-base sm:text-sm"
          placeholder="https://www.youtube.com/watch?v=…" maxLength={4096} disabled={busy} value={input}
          onChange={event => { if (id !== videoID(event.target.value) || !id) reset(); setInput(event.target.value); }} />
      </label>
      {ports && ports.ports.length > 1 && <label className="col-span-full min-w-0 text-sm font-medium @min-[540px]:col-span-4">
        Порт для этого видео
        <Select className="mt-2 text-base sm:text-sm" value={port} disabled={busy} onChange={event => { reset(); setPort(Number(event.target.value)); }}>
          <option value={0}>{ports.port} · по умолчанию</option>
          {ports.ports.filter(value => value !== ports.port).map(value => <option key={value} value={value}>{value}</option>)}
        </Select>
      </label>}
    </div>
    {input.trim() && !url && <p className="text-sm text-content-muted">Нужна полная ссылка на одно видео или Shorts.</p>}
    {url && !options && !error && <p role="status" className="flex items-center gap-2 text-sm text-content-muted">
      <Loader2 aria-hidden className="size-4 shrink-0 animate-spin text-brand" />Проверяем качество, звук и субтитры…
    </p>}
    {error && <div className="space-y-2">
      <p role="alert" className="text-sm text-destructive">{error}</p>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" onClick={() => { reset(); setRetry(value => value + 1); }}><RefreshCw className="size-4" />Повторить</Button>
        <Button variant="ghost" onClick={upload}>Загрузить файл</Button>
      </div>
    </div>}
    {job?.status === "failed" && <div className="flex flex-wrap gap-2">
      {url && <Button variant="outline" onClick={() => { reset(); setRetry(value => value + 1); }}><RefreshCw className="size-4" />Обновить варианты</Button>}
      <Button variant="ghost" onClick={upload}>Загрузить файл</Button>
    </div>}
    {options && url && <Choices options={options} url={url} busy={busy} submit={submit} />}
    <p className="text-xs leading-relaxed text-content-muted">Загружайте только ролики, которые вам разрешено сохранять. Плейлисты и трансляции не поддерживаются. <Link className="focus-ring rounded text-brand underline underline-offset-2" to="/settings#youtube-proxy-heading">Настройки прокси</Link></p>
  </div>;
}

function Choices({ options, url, busy, submit }: Pick<Props, "busy" | "submit"> & { options: YouTubeOptions; url: string }) {
  const [height, setHeight] = useState(options.qualities[0].height);
  const [audio, setAudio] = useState(options.audio[0]?.id ?? "");
  const [subtitle, setSubtitle] = useState("");
  const quality = options.qualities.find(item => item.height === height)!;
  const track = quality.combined ? undefined : options.audio.find(item => item.id === audio);
  const total = quality.bytes && (quality.combined || track?.bytes) ? quality.bytes + (track?.bytes ?? 0) : 0;
  const field = "col-span-full min-w-0 text-sm font-medium @min-[660px]:col-span-4";
  const control = "mt-2 truncate text-base sm:text-sm";
  return <form className="space-y-4 border-t border-divider pt-4" onSubmit={event => {
    event.preventDefault();
    if (!busy) void submit({ url, port: options.port, quality: height, audio: track?.id ?? "", subtitle });
  }}>
    <div>
      <p className="break-words text-lg font-semibold [overflow-wrap:anywhere]">{options.title}</p>
      <p className="mt-1 text-sm tabular-nums text-content-muted">
        {["MP4", options.duration > 0 && formatTime(options.duration), total > 0 && "≈ " + formatBytes(total)].filter(Boolean).join(" · ")}
      </p>
    </div>
    <div className="grid grid-cols-12 gap-4">
      <label className={field}>Качество
        <Select className={control} value={height} disabled={busy} onChange={event => setHeight(Number(event.target.value))}>
          {options.qualities.map(item => <option key={item.height} value={item.height}>{item.height}p{item.fps ? " · " + item.fps + " кадр/с" : ""}</option>)}
        </Select>
      </label>
      <label className={field}>Звуковая дорожка
        <Select className={control} value={track?.id ?? ""} disabled={busy || quality.combined || options.audio.length < 2} onChange={event => setAudio(event.target.value)}>
          {quality.combined ? <option value="">Встроенная в видео</option> : options.audio.map(item => <option key={item.id} value={item.id}>{audioLabel(item)}</option>)}
        </Select>
      </label>
      <label className={field}>Субтитры
        <Select className={control} value={subtitle} disabled={busy || !options.subtitles.length} onChange={event => setSubtitle(event.target.value)}>
          <option value="">{options.subtitles.length ? "Без субтитров" : "Нет доступных"}</option>
          {options.subtitles.map(code => <option key={code} value={code}>{languageName(code)}</option>)}
        </Select>
      </label>
    </div>
    <Button type="submit" className="w-full @min-[540px]:w-auto" disabled={busy}><Download className="size-4" />{busy ? "Загрузка…" : "Добавить в библиотеку"}</Button>
  </form>;
}
