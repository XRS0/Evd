import { useMemo, useState } from "react";
import { ArrowRight, Bookmark, Check, Clock3, Download, Film, Loader2, Play, Plus, RefreshCw } from "lucide-react";
import { Link, useNavigate } from "react-router-dom";
import { useAppContext, useTorrents, useWatchHistory, type HistoryEntry, type VideoItem } from "../contexts/AppContext";
import { snapshotSummary } from "../lib/torrentQueue";
import { Button, buttonVariants } from "../components/ui/button";
import { Progress } from "../components/ui/progress";
import { MediaFrame, WatchLaterButton, mediaColumnClass, mediaGridClass } from "../components/MediaFrame";
import { useMediaDetails, type MediaDetails } from "../lib/media";
import { formatTime } from "../lib/playerTime";
import { formatBytes } from "../lib/formatBytes";
import { getResumeTime, getVideoTitle } from "../lib/utils";

const insetFocusClass = "focus-ring focus-visible:-outline-offset-4";
const linkClass = buttonVariants({ variant: "link", className: "px-0" });
const featureClass = "surface grid min-w-0 grid-cols-12 overflow-hidden";
const featureMediaClass = "relative col-span-12 min-w-0 @min-[760px]:col-span-7";
const featureBodyClass = "col-span-12 flex min-w-0 flex-col justify-center gap-4 p-4 sm:gap-6 sm:p-6 @min-[760px]:col-span-5 @min-[960px]:p-8";
const percentOf = (position: number, duration: number) => Number.isFinite(position) && duration > 0 ? Math.round(Math.max(0, Math.min(100, position / duration * 100))) : 0;

type VideoActions = {
  video: VideoItem;
  entry?: HistoryEntry;
  later: boolean;
  openingPath: string | null;
  onPlay: (video: VideoItem) => void;
  onLater: (path: string) => void;
};

function VideoFacts({ video, details, loading, durationInFrame = false }: { video: VideoItem; details: MediaDetails | null; loading: boolean; durationInFrame?: boolean }) {
  return <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums text-content-muted">
    {loading ? <span>Загружаем сведения…</span> : details ? <>
      {!durationInFrame && <span>{details.duration > 0 ? formatTime(details.duration) : "Длительность неизвестна"}</span>}
      {details.width > 0 && details.height > 0 && <span>{details.width} × {details.height}</span>}
    </> : <span>Сведения недоступны</span>}
    <span>{video.path.split(".").pop()?.toUpperCase() || "ВИДЕО"}</span>
    <span>{formatBytes(video.size)}</span>
  </div>;
}

function FeaturedVideo({ video, entry, later, openingPath, onPlay, onLater }: VideoActions) {
  const media = useMediaDetails(video.path);
  const resume = getResumeTime(entry);
  const title = getVideoTitle(video.path);
  return <article aria-labelledby="home-feature-title" className={featureClass}>
    <button type="button" aria-label={`${resume > 0 ? "Продолжить" : "Смотреть"}: ${title}`} disabled={openingPath !== null} onClick={() => onPlay(video)} className={`${featureMediaClass} group block text-left disabled:opacity-60 ${insetFocusClass}`}>
      <MediaFrame url={media.details?.thumbnailUrl} loading={media.loading} priority className="h-full @min-[760px]:min-h-72" />
      <span aria-hidden="true" className="absolute bottom-4 left-4 flex h-12 w-12 items-center justify-center rounded-full bg-black/75 text-white transition-colors group-hover:bg-primary group-focus-visible:bg-primary">{openingPath === video.path ? <Loader2 className="h-5 w-5 animate-spin" /> : <Play className="ml-0.5 h-5 w-5 fill-current" />}</span>
    </button>
    <div className={featureBodyClass}>
      <div className="flex items-start justify-between gap-4">
        <h2 id="home-feature-title" title={title} className="line-clamp-3 min-w-0 break-words text-2xl font-semibold leading-tight tracking-tight sm:text-3xl [overflow-wrap:anywhere]">{title}</h2>
        <WatchLaterButton title={title} later={later} onToggle={() => onLater(video.path)} />
      </div>
      <VideoFacts video={video} details={media.details} loading={media.loading} />
      {entry?.completed ? <p className="inline-flex items-center gap-2 text-sm text-success"><Check aria-hidden="true" className="h-4 w-4" />Вы уже смотрели это видео</p> : resume > 0 ? <div className="space-y-2">
        <p className="flex items-center gap-2 text-sm tabular-nums text-content-muted"><Clock3 aria-hidden="true" className="h-4 w-4" />Остановились на {formatTime(resume)}</p>
        <Progress label={`Просмотр: ${title}`} value={percentOf(resume, entry?.duration ?? 0)} />
      </div> : <p className="max-w-prose text-sm leading-relaxed text-content-muted">Недавно добавлено в библиотеку.</p>}
      {media.error && <div className="text-xs leading-relaxed text-content-muted"><p>{media.error}</p><button type="button" onClick={media.retry} className={linkClass}>Повторить загрузку сведений</button></div>}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Button size="lg" disabled={openingPath !== null} onClick={() => onPlay(video)}>
          {openingPath === video.path ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" /> : <Play aria-hidden="true" className="h-4 w-4 fill-current" />}
          {openingPath === video.path ? "Открываем…" : resume > 0 ? "Продолжить" : entry?.completed ? "Смотреть снова" : "Смотреть"}
        </Button>
        <Link to="/library" className={linkClass}>В библиотеку<ArrowRight aria-hidden="true" className="h-4 w-4" /></Link>
      </div>
    </div>
  </article>;
}

function VideoTile({ video, entry, later, openingPath, onPlay, onLater }: VideoActions) {
  const media = useMediaDetails(video.path);
  const title = getVideoTitle(video.path);
  const resume = getResumeTime(entry);
  return <article aria-label={title} className={mediaColumnClass}>
    <div className="relative">
      <button type="button" aria-label={`${resume > 0 ? "Продолжить" : "Смотреть"}: ${title}`} disabled={openingPath !== null} onClick={() => onPlay(video)} className="focus-ring group relative block w-full overflow-hidden rounded-xl text-left disabled:opacity-60">
        <MediaFrame url={media.details?.thumbnailUrl} loading={media.loading} duration={media.details?.duration || entry?.duration} title={title}
          completed={entry?.completed} progress={entry?.completed ? 100 : percentOf(resume, entry?.duration ?? 0)} />
        <span aria-hidden="true" className="absolute bottom-3 left-3 flex h-10 w-10 items-center justify-center rounded-full bg-black/75 text-white transition-colors group-hover:bg-primary group-focus-visible:bg-primary">{openingPath === video.path ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="ml-0.5 h-4 w-4 fill-current" />}</span>
      </button>
      <WatchLaterButton title={title} later={later} onToggle={() => onLater(video.path)} overlay />
    </div>
    <div className="space-y-1 pt-3">
      <h3 title={title} className="line-clamp-2 break-words text-base font-semibold leading-6 tracking-tight [overflow-wrap:anywhere]">{title}</h3>
      <VideoFacts video={video} details={media.details} loading={media.loading} durationInFrame />
      {entry?.completed ? <p className="flex items-center gap-1.5 text-xs text-success"><Check aria-hidden="true" className="h-3.5 w-3.5" />Просмотрено</p> : resume > 0 && <p className="text-xs tabular-nums text-brand">Продолжить с {formatTime(resume)}</p>}
      {media.error && <button type="button" onClick={media.retry} className={linkClass}>Повторить загрузку сведений</button>}
    </div>
  </article>;
}

export function OverviewPage() {
  const { activeVideo, playVideo, videos, isLibraryLoading, refreshVideos } = useAppContext();
  const { transmissionStatus, transmissionError, torrents, isTorrentLoading, refreshTorrents } = useTorrents();
  const { watchHistory, watchLater, toggleWatchLater } = useWatchHistory();
  const navigate = useNavigate();
  const [openingPath, setOpeningPath] = useState<string | null>(null);
  const historyByPath = useMemo(() => new Map(watchHistory.map(entry => [entry.path, entry])), [watchHistory]);
  const laterSet = useMemo(() => new Set(watchLater), [watchLater]);
  const library = useMemo(() => {
    const byPath = new Map<string, VideoItem>();
    const byName = new Map<string, VideoItem>();
    for (const video of videos) {
      byPath.set(video.path, video);
      if (!byName.has(video.name)) byName.set(video.name, video);
    }
    return { byPath, byName };
  }, [videos]);
  const continueWatching = useMemo(() => {
    return watchHistory.flatMap(entry => {
      if (!getResumeTime(entry)) return [];
      const video = library.byPath.get(entry.path) ?? library.byName.get(entry.path);
      return video ? [{ ...entry, video }] : [];
    }).sort((a, b) => b.lastWatchedAt - a.lastWatchedAt);
  }, [library, watchHistory]);
  const laterVideos = useMemo(() => watchLater.flatMap(path => {
    const video = library.byPath.get(path);
    return video ? [video] : [];
  }), [library, watchLater]);
  const { activeCount, visibleTransfers, downloadRate } = useMemo(() => {
    const transfers = torrents.map(torrent => ({ torrent, summary: snapshotSummary(torrent) }));
    const active = transfers.filter(({ summary }) => summary.active);
    return {
      activeCount: active.length,
      visibleTransfers: (active.length ? active : transfers).slice(0, 3),
      downloadRate: active.reduce((sum, { torrent }) => sum + torrent.rateDownload, 0),
    };
  }, [torrents]);
  const connected = transmissionStatus === "online";
  const initialLoading = isLibraryLoading && videos.length === 0;
  const featured = videos[0];
  const catalogueVideos = videos.slice(1, 9);

  const handlePlay = async (video: VideoItem) => {
    if (openingPath !== null) return;
    setOpeningPath(video.path);
    try { await playVideo(video); navigate("/player"); }
    finally { setOpeningPath(null); }
  };

  return <div className="@container mx-auto max-w-[1200px] space-y-6 pb-6 sm:space-y-8">
    <header className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
      <div><h1 className="page-title">Что посмотрим?</h1><p className="page-description mt-2">{initialLoading ? "Загружаем вашу библиотеку…" : videos.length ? `${videos.length} видео в библиотеке` : "В библиотеке пока нет видео."}</p></div>
      <div className="flex flex-wrap items-center gap-4">
        {activeVideo && <Link to="/player" title={activeVideo.name} className={linkClass}><Play aria-hidden="true" className="h-4 w-4" />В плеер</Link>}
        <Button variant="outline" onClick={() => navigate("/library#import")}><Plus aria-hidden="true" className="h-4 w-4" />Добавить видео</Button>
      </div>
    </header>

    {initialLoading ? <section role="status" aria-label="Загрузка библиотеки" className={featureClass}>
      <div className={`${featureMediaClass} aspect-video w-full bg-divider motion-safe:animate-pulse @min-[760px]:min-h-72`} />
      <div className={`${featureBodyClass} motion-safe:animate-pulse`}>
        <div className="h-8 w-4/5 rounded bg-divider" />
        <div className="h-4 w-3/5 rounded bg-divider" />
        <div className="h-12 w-36 rounded-xl bg-divider" />
      </div>
    </section> : featured ? (
      <FeaturedVideo video={featured} entry={historyByPath.get(featured.path)} later={laterSet.has(featured.path)} openingPath={openingPath} onPlay={handlePlay} onLater={toggleWatchLater} />
    ) : <section aria-labelledby="home-empty-title" className="surface flex min-h-80 flex-col items-center justify-center px-4 py-12 text-center">
      <Film aria-hidden="true" className="mb-4 size-10 text-content-muted" strokeWidth={1.5} />
      <h2 id="home-empty-title" className="section-title">Первое видео — начало коллекции</h2>
      <p className="page-description mt-2 max-w-md">Загрузите файл, добавьте ссылку YouTube или выберите торрент. Здесь появятся настоящие кадры и сведения из ваших видео.</p>
      <div className="mt-6 flex flex-wrap justify-center gap-2">
        <Button onClick={() => navigate("/library#import")}><Plus aria-hidden="true" className="size-4" />Добавить видео</Button>
        <Link to="/torrents" className={buttonVariants({ variant: "outline" })}>Открыть торренты</Link>
      </div>
      <Button variant="link" className="mt-2" onClick={() => void refreshVideos()}>Обновить список</Button>
    </section>}

    {continueWatching.length > 0 && <section aria-labelledby="home-continue-title" className="min-w-0">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-1"><h2 id="home-continue-title" className="section-title">Продолжить просмотр</h2><Link to="/library?view=continue" className={linkClass}>Все начатые ({continueWatching.length})<ArrowRight aria-hidden="true" className="h-4 w-4" /></Link></div>
      <ul aria-label="Начатые видео" className="grid auto-cols-[minmax(240px,1fr)] grid-flow-col gap-4 overflow-x-auto pb-2 sm:auto-cols-[minmax(260px,1fr)]">
        {continueWatching.slice(0, 12).map(item => <li key={item.path} className="min-w-0"><button type="button" disabled={openingPath !== null} onClick={() => void handlePlay(item.video)} aria-label={`Продолжить ${getVideoTitle(item.video.path)} с ${formatTime(item.currentTime)}`} className={`flex h-full min-h-32 w-full min-w-0 flex-col gap-3 surface p-4 text-left transition-colors hover:bg-panel-hover disabled:opacity-50 ${insetFocusClass}`}>
          <span className="flex w-full items-start justify-between gap-4"><span className="line-clamp-2 min-w-0 break-words text-sm font-semibold leading-5 [overflow-wrap:anywhere]">{getVideoTitle(item.video.path)}</span>{openingPath === item.video.path ? <Loader2 aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-brand" /> : <Play aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-brand" />}</span>
          <span className="mt-auto text-xs tabular-nums text-content-muted">С {formatTime(item.currentTime)} · {formatTime(item.duration)}</span>
          <Progress label={`Просмотр: ${getVideoTitle(item.video.path)}`} value={percentOf(item.currentTime, item.duration)} />
        </button></li>)}
      </ul>
    </section>}

    {catalogueVideos.length > 0 && <section aria-labelledby="home-library-title">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-1"><h2 id="home-library-title" className="section-title">Ещё в библиотеке</h2><Link to="/library" className={linkClass}>Все видео ({videos.length})<ArrowRight aria-hidden="true" className="h-4 w-4" /></Link></div>
      <div className={mediaGridClass}>
        {catalogueVideos.map(video => <VideoTile key={video.path} video={video} entry={historyByPath.get(video.path)} later={laterSet.has(video.path)} openingPath={openingPath} onPlay={handlePlay} onLater={toggleWatchLater} />)}
      </div>
    </section>}

    <div className="grid min-w-0 grid-cols-12 gap-y-8 @min-[760px]:gap-x-8 border-t border-divider pt-6 sm:pt-8">
      <section aria-labelledby="home-later-title" className="col-span-12 min-w-0 @min-[760px]:col-span-6">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-1"><h2 id="home-later-title" className="section-title flex items-center gap-2"><Bookmark aria-hidden="true" className="h-4 w-4 text-brand" />Смотреть позже</h2><Link to="/library?view=later" className={linkClass}>Весь список ({laterVideos.length})<ArrowRight aria-hidden="true" className="h-4 w-4" /></Link></div>
        {initialLoading ? <p role="status" className="py-3 text-sm text-content-muted">Загрузка списка…</p> : laterVideos.length ? <ul className="divide-y divide-divider">{laterVideos.slice(0, 8).map(video => <li key={video.path}><button type="button" disabled={openingPath !== null} onClick={() => void handlePlay(video)} className="focus-ring flex min-h-16 w-full items-center justify-between gap-4 rounded-lg py-3 text-left hover:text-brand disabled:opacity-50"><span className="line-clamp-2 min-w-0 break-words text-sm font-medium [overflow-wrap:anywhere]">{getVideoTitle(video.path)}</span>{openingPath === video.path ? <Loader2 aria-hidden="true" className="h-4 w-4 shrink-0 animate-spin text-brand" /> : <Play aria-hidden="true" className="h-4 w-4 shrink-0 text-brand" />}</button></li>)}</ul> : <p className="max-w-md py-3 text-sm leading-relaxed text-content-muted">Нажмите на закладку у видео, чтобы оставить его на другой вечер. Ваш список будет здесь.</p>}
      </section>

      <section aria-labelledby="home-downloads-title" className="col-span-12 min-w-0 @min-[760px]:col-span-6">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-1"><h2 id="home-downloads-title" className="section-title flex items-center gap-2"><Download aria-hidden="true" className="h-4 w-4 text-brand" />Загрузки</h2><Link to="/torrents" className={linkClass}>Открыть очередь<ArrowRight aria-hidden="true" className="h-4 w-4" /></Link></div>
        {isTorrentLoading ? <p role="status" className="flex items-center gap-2 py-3 text-sm text-content-muted"><Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />Подключаемся к загрузкам…</p> : !connected ? <div className="space-y-2 py-3">
          <p role="status" className="text-sm font-medium text-content-muted">Сервис загрузок недоступен. Видео из библиотеки можно смотреть.</p>
          {transmissionError && <details className="text-xs leading-relaxed text-content-muted"><summary className="min-h-11 cursor-pointer py-3">Техническая информация</summary><p className="max-w-prose break-words [overflow-wrap:anywhere]">{transmissionError}</p></details>}
          <Button variant="outline" onClick={() => void refreshTorrents()}><RefreshCw aria-hidden="true" className="h-4 w-4" />Проверить подключение</Button>
        </div> : <>
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1 pb-3 text-sm text-content-muted"><span className="inline-flex items-center gap-2"><span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-success" />{activeCount ? `В работе · ${activeCount}` : "Нет активных загрузок"}</span>{downloadRate > 0 && <span className="text-xs tabular-nums">{formatBytes(downloadRate)}/с</span>}</p>
          {visibleTransfers.length ? <ul aria-label={activeCount ? "Активные загрузки" : "Последние торренты"} className="divide-y divide-divider">{visibleTransfers.map(({ torrent, summary }) => {
            const { current, progress, label } = summary;
            const title = torrent.displayName || torrent.name;
            const fileName = summary.selectedCount > 1
              ? `Скачано ${summary.selectedCompleted} из ${summary.selectedCount} выбранных`
              : !summary.selectedCount && torrent.files.length > 1
                ? `Скачано ${summary.completed} из ${torrent.files.length}`
                : torrent.files.length > 1 && current ? current.name || current.path : "";
            return <li key={torrent.id}><Link to={`/torrents?id=${torrent.id}`} aria-label={`Открыть торрент: ${title}`} className="focus-ring block rounded-lg py-3 hover:text-brand">
              <p title={title} className="truncate text-sm font-medium">{title}</p>
              {fileName && <p title={fileName} className="mt-1 truncate text-xs text-content-muted">{fileName}</p>}
              <div className="mt-2 flex items-center justify-between gap-3 text-xs tabular-nums text-content-muted"><span className="min-w-0 truncate">{label}</span><span className="shrink-0 tabular-nums">{progress}%</span></div>
              <Progress label={`Загрузка: ${fileName || title}`} value={progress} tone={progress === 100 ? "success" : summary.paused ? "muted" : "primary"} className="mt-2" />
            </Link></li>;
          })}</ul> : <p className="py-3 text-sm leading-relaxed text-content-muted">Очередь пуста. Добавьте торрент и выберите нужный файл.</p>}
        </>}
      </section>
    </div>
  </div>;
}
