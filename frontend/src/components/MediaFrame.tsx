import { useState } from "react";
import { Bookmark, Film } from "lucide-react";
import { formatTime } from "../lib/playerTime";
import { cn } from "../lib/utils";
import { Progress } from "./ui/progress";

// Keep tiles and loading placeholders aligned when the details pane changes the available width.
export const mediaGridClass = "grid min-w-0 grid-cols-12 items-stretch gap-x-4 gap-y-6";
export const mediaColumnClass = "col-span-12 min-w-0 @min-[520px]:col-span-6 @min-[792px]:col-span-4 @min-[1088px]:col-span-3";

type MediaFrameProps = {
  url?: string;
  loading: boolean;
  className?: string;
  priority?: boolean;
  duration?: number;
  progress?: number;
  completed?: boolean;
  title?: string;
};

export function MediaFrame(props: MediaFrameProps) {
  return <FrameImage key={props.url || ""} {...props} />;
}

function FrameImage({ url, loading, className, priority, duration, progress = 0, completed, title }: MediaFrameProps) {
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const pending = !loaded && (loading || (url && !failed));

  // A new URL mounts fresh state. The same 16:9 space is reserved while loading and on failure.
  return <div className={cn("relative flex aspect-video w-full items-center justify-center overflow-hidden bg-panel-hover text-content-muted", className)}>
    {url && !failed && <img src={url} alt="" decoding="async" loading={priority ? "eager" : "lazy"} fetchPriority={priority ? "high" : "auto"}
      onLoad={() => setLoaded(true)} onError={() => setFailed(true)}
      className={cn("absolute inset-0 size-full object-cover transition-opacity duration-200", !loaded && "opacity-0")} />}
    {pending ? <span className="absolute inset-0 bg-divider/60 motion-safe:animate-pulse"><span className="sr-only">Загрузка кадра…</span></span>
      : !loaded && <span className="flex flex-col items-center gap-2 text-xs"><Film aria-hidden="true" className="size-6" />Кадр недоступен</span>}
    {!!duration && duration > 0 && <span className="absolute bottom-3 right-3 rounded-md bg-black/80 px-2 py-1 text-xs font-medium tabular-nums text-white">{formatTime(duration)}</span>}
    {progress > 0 && <Progress value={progress} label={title ? `Просмотр: ${title}` : "Просмотр"}
      tone={completed ? "success" : "primary"} className="absolute inset-x-0 bottom-0 h-1 rounded-none bg-black/40" />}
  </div>;
}

export function WatchLaterButton({ title, later, onToggle, overlay = false }: {
  title: string; later: boolean; onToggle: () => void; overlay?: boolean;
}) {
  const label = later ? "Убрать из отложенных" : "Смотреть позже";
  return <button type="button" aria-label={`${label}: ${title}`} title={label} aria-pressed={later} onClick={onToggle}
    className={cn("focus-ring flex size-11 shrink-0 items-center justify-center rounded-xl transition-colors",
      overlay ? "absolute right-2 top-2 text-white" : "border border-divider",
      overlay
        ? later ? "bg-primary hover:bg-action-hover" : "bg-black/65 hover:bg-black/85"
        : later ? "bg-nav-active text-nav-ink" : "bg-panel text-content-muted hover:bg-panel-hover hover:text-content"
    )}>
    <Bookmark aria-hidden="true" className={cn("size-[18px]", later && "fill-current")} />
  </button>;
}
