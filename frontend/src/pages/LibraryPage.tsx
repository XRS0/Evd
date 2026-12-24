import { YouTubeImportForm } from "../components/YouTubeImportForm";
import type { YouTubeRequest } from "../lib/youtube";
import { DeviceButton } from "../components/Devices";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, buttonVariants } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Select } from "../components/ui/select";
import { Progress } from "../components/ui/progress";
import { useAppContext, useVideoTransfers, useWatchHistory, type HistoryEntry, type VideoItem } from "../contexts/AppContext";
import { ArrowLeft, ArrowRight, Bookmark, Info, ArrowDownWideNarrow, Film, UploadCloud, Trash2, Play, Search, X, Check, Youtube, Loader2 } from "lucide-react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { getResumeTime, getVideoTitle } from "../lib/utils";
import { filterLibrary, indexLibrary, libraryLists, searchLibrary, sortLabels, type LibraryOrder, type LibraryView } from "../lib/library";
import { useMediaDetails } from "../lib/media";
import { MediaFrame, WatchLaterButton, mediaColumnClass, mediaGridClass } from "../components/MediaFrame";
import { formatTime } from "../lib/playerTime";
import { formatBytes } from "../lib/formatBytes";

const formatDate = (unixSeconds: number) => unixSeconds ? new Date(unixSeconds * 1000).toLocaleDateString() : "Нет данных";

const views: { value: LibraryView; label: string; empty: string }[] = [
  { value: "all", label: "Все видео", empty: "Загрузите файл, вставьте ссылку YouTube или добавьте торрент." },
  { value: "continue", label: "Продолжить", empty: "Здесь появятся начатые видео с сохранённой позицией просмотра." },
  { value: "later", label: "Смотреть позже", empty: "Нажмите «Смотреть позже» на карточке, чтобы сохранить видео в этот список." },
  { value: "watched", label: "Просмотрено", empty: "Здесь появятся завершённые видео и те, которые вы отметите просмотренными." },
];
const PAGE_SIZE = 24;

// Only nearby cards subscribe to the metadata cache. Offscreen rows must not
// keep scheduling refreshes after scrolling through a large collection.
const observers = new Map<Element, (visible: boolean) => void>();
let observer: IntersectionObserver | undefined;
function observeCard(element: Element, notify: (visible: boolean) => void) {
  if (typeof IntersectionObserver === "undefined") {
    notify(true);
    return;
  }
  observer ??= new IntersectionObserver(entries => {
    for (const entry of entries) observers.get(entry.target)?.(entry.isIntersecting);
  }, { rootMargin: "360px 0px" });
  observers.set(element, notify);
  observer.observe(element);
  return () => {
    observers.delete(element);
    observer?.unobserve(element);
    if (!observers.size) {
      observer?.disconnect();
      observer = undefined;
    }
  };
}

const LibraryCard = React.memo(function LibraryCard({ item, title, history, later, selected, startingPath, onDetails, onPlay, onLater, onWatched }: {
  item: VideoItem; title: string; history?: HistoryEntry; later: boolean; selected: boolean; startingPath: string | null;
  onDetails: (path: string, trigger: HTMLButtonElement) => void;
  onPlay: (item: VideoItem) => void;
  onLater: (path: string) => void;
  onWatched: (item: VideoItem, completed: boolean) => void;
}) {
  const ref = useRef<HTMLElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => { if (ref.current) return observeCard(ref.current, setVisible); }, []);
  const { details, error, loading, retry } = useMediaDetails(visible ? item.path : undefined);
  const resume = getResumeTime(history);
  const completed = history?.completed === true;
  const duration = details?.duration || history?.duration || 0;
  const progress = completed ? 100 : duration > 0 ? Math.min(100, Math.round(resume / duration * 100)) : 0;
  const action = resume ? "Продолжить" : completed ? "Снова" : "Смотреть";
  const watched = completed ? "Снять отметку" : "Отметить просмотренным";
  return (
    <article ref={ref} aria-label={title} className={`${mediaColumnClass} relative flex flex-col gap-3`}>
      <button type="button" aria-label={`Сведения: ${title}`} aria-expanded={selected} aria-controls={selected ? "video-details" : undefined}
        onClick={event => onDetails(item.path, event.currentTarget)}
        className={`focus-ring min-w-0 rounded-xl text-left transition-colors ${selected ? "text-brand" : "hover:text-brand"}`}>
        <MediaFrame url={details?.thumbnailUrl} loading={!visible || loading}
          duration={duration} progress={progress} completed={completed} title={title}
          className={`rounded-xl bg-panel ${selected ? "ring-2 ring-primary" : ""}`} />
        <h3 title={title} className="mt-3 line-clamp-2 text-base font-semibold leading-6 tracking-tight [overflow-wrap:anywhere]">{title}</h3>
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums text-content-muted">
          <span>{item.path.split(".").pop()?.toUpperCase()}</span>
          {details && details.width > 0 && details.height > 0 && <span>{details.width} × {details.height}</span>}
          <span>{formatBytes(item.size)}</span>
          {completed ? <span className="text-success">Просмотрено</span> : resume > 0 && <span className="text-brand">С {formatTime(resume)}</span>}
        </div>
      </button>
      <div className="absolute left-2 top-2 rounded-xl bg-background/95"><DeviceButton path={item.path} position={resume} /></div>
      <WatchLaterButton title={title} later={later} onToggle={() => onLater(item.path)} overlay />
      {error && <div className="text-xs text-destructive">
        <p className="[overflow-wrap:anywhere]">{error}</p>
        <Button type="button" onClick={retry} variant="link" className="px-0">Повторить загрузку сведений</Button>
      </div>}
      <div className="mt-auto flex items-center gap-1">
        <Button variant="secondary" className="mr-auto min-w-0 px-3 text-brand" aria-label={`${action}: ${title}`}
          disabled={startingPath !== null} onClick={() => onPlay(item)}>
          {startingPath === item.path ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" /> : <Play aria-hidden="true" className="h-3.5 w-3.5 fill-current" />}
          {startingPath === item.path ? "Открываем…" : action}
        </Button>
        <Button variant="ghost" size="icon" className={completed ? "bg-success/10 text-success hover:text-success" : "text-content-muted"} title={watched} aria-label={`${watched}: ${title}`} aria-pressed={completed} onClick={() => onWatched(item, !completed)}>
          <Check aria-hidden="true" className="h-5 w-5" />
        </Button>
        <Button variant="ghost" size="icon" className={selected ? "bg-nav-active text-nav-ink" : "text-content-muted"} title="Детали" aria-label={`Детали: ${title}`} aria-expanded={selected} aria-controls={selected ? "video-details" : undefined} onClick={event => onDetails(item.path, event.currentTarget)}>
          <Info aria-hidden="true" className="h-[18px] w-[18px]" />
        </Button>
      </div>
    </article>
  );
});

export function LibraryPage() {
  const { playVideo, videos, isLibraryLoading } = useAppContext();
  const {
    isUploading, uploadProgress, uploadMessage, uploadVideo, youtubeDownloadJob, startYouTubeDownload,
    clearYouTubeDownload, deleteVideo,
  } = useVideoTransfers();
  const { watchHistory, watchLater, toggleWatchLater, markWatched } = useWatchHistory();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const view: LibraryView = views.find(item => item.value === searchParams.get("view"))?.value || "all";
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const sort = searchParams.get("sort");
  const order: LibraryOrder = sort === "title" || sort === "size" ? sort : "recent";
  useEffect(() => { setLimit(PAGE_SIZE); }, [view, order, searchQuery]);
  const changeFilter = (key: "sort" | "view", value: string) => {
    setSearchParams(previous => {
      const next = new URLSearchParams(previous);
      if (value === "all" || value === "recent") next.delete(key);
      else next.set(key, value);
      return next;
    });
  };
  const [isDeleting, setIsDeleting] = useState(false);
  const [startingPath, setStartingPath] = useState<string | null>(null);
  const [showYouTubeImport, setShowYouTubeImport] = useState(false);
  const [submittingLink, setSubmittingLink] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const importButtonRef = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const detailRef = useRef<HTMLElement>(null);
  const selectionTriggerRef = useRef<HTMLButtonElement | null>(null);
  const restoreFocusRef = useRef(false);
  const importFocusRef = useRef(false);
  const selectedMovie = useMemo(() => selectedPath === null ? undefined : videos.find(video => video.path === selectedPath), [videos, selectedPath]);
  const historyByPath = useMemo(() => new Map(watchHistory.map((entry) => [entry.path, entry])), [watchHistory]);
  const laterPaths = useMemo(() => new Set(watchLater), [watchLater]);
  const selectedMedia = useMediaDetails(selectedMovie?.path);
  const index = useMemo(() => indexLibrary(videos), [videos]);
  const lists = useMemo(() => libraryLists(index, historyByPath, laterPaths), [index, historyByPath, laterPaths]);
  // Keep the expensive locale-aware sort independent of keystrokes and unrelated list changes.
  const activeRows = lists[view];
  const orderedLibrary = useMemo(() => searchLibrary(activeRows, "", order), [activeRows, order]);
  const filteredLibrary = useMemo(() => filterLibrary(orderedLibrary, searchQuery), [orderedLibrary, searchQuery]);
  const selectedHistory = selectedMovie ? historyByPath.get(selectedMovie.path) : undefined;
  const canResume = getResumeTime(selectedHistory) > 0;
  const isYouTubeDownloading = submittingLink || youtubeDownloadJob?.status === "queued" || youtubeDownloadJob?.status === "downloading" || youtubeDownloadJob?.status === "processing";
  const youTubeStatus = youtubeDownloadJob?.status === "queued" ? "В очереди…"
    : youtubeDownloadJob?.status === "downloading" ? "Загружаем видео…"
      : youtubeDownloadJob?.status === "processing" ? "Готовим MP4…"
        : youtubeDownloadJob?.status === "complete" ? `В библиотеку добавлено видео ${youtubeDownloadJob.filePath || ""}`
          : youtubeDownloadJob?.status === "failed" ? "Не удалось загрузить видео"
            : "";

  useEffect(() => {
    if (location.hash !== "#import") return;
    importFocusRef.current = true;
    setSelectedPath(null);
    if (importButtonRef.current?.getClientRects().length) {
      importButtonRef.current.focus();
      importFocusRef.current = false;
    }
  }, [location.hash, location.key]);

  useEffect(() => {
    if (isYouTubeDownloading) setShowYouTubeImport(true);
  }, [isYouTubeDownloading]);

  useEffect(() => {
    if (selectedMovie) {
      detailRef.current?.focus();
      return;
    }
    if (!restoreFocusRef.current && !importFocusRef.current) return;
    // Wait until the mobile collection is visible again before restoring focus.
    const frame = requestAnimationFrame(() => {
      const trigger = selectionTriggerRef.current;
      const target = importFocusRef.current ? importButtonRef.current : trigger?.isConnected && trigger.getClientRects().length ? trigger : searchInputRef.current;
      target?.focus();
      restoreFocusRef.current = false;
      importFocusRef.current = false;
    });
    return () => cancelAnimationFrame(frame);
  }, [selectedPath, selectedMovie?.path]);

  const closeDetails = () => {
    restoreFocusRef.current = true;
    setSelectedPath(null);
  };

  const handleImport = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) void uploadVideo(file);
  };

  const openYouTubeImport = () => {
    if (!isYouTubeDownloading) clearYouTubeDownload();
    setShowYouTubeImport(true);
  };

  const closeYouTubeImport = () => {
    if (isYouTubeDownloading) return;
    setShowYouTubeImport(false);
    clearYouTubeDownload();
  };

  const handleYouTubeImport = async (input: YouTubeRequest) => {
    if (isYouTubeDownloading) return;
    setSubmittingLink(true);
    try {
      await startYouTubeDownload(input);
    } finally {
      setSubmittingLink(false);
    }
  };

  const handleDelete = async () => {
    if (!selectedMovie || isDeleting || !confirm(`Удалить файл «${selectedMovie.path}» из общей библиотеки?`)) return;
    setIsDeleting(true);
    try {
      if (await deleteVideo(selectedMovie.path)) closeDetails();
    } finally {
      setIsDeleting(false);
    }
  };

  const handlePlay = useCallback(async (movie: VideoItem) => {
    if (startingPath !== null) return;
    setStartingPath(movie.path);
    try {
      await playVideo(movie);
      navigate("/player");
    } finally {
      setStartingPath(null);
    }
  }, [startingPath, playVideo, navigate]);

  const openDetails = useCallback((path: string, trigger: HTMLButtonElement) => {
    selectionTriggerRef.current = trigger;
    if (selectedPath === path) detailRef.current?.focus();
    else setSelectedPath(path);
  }, [selectedPath]);

  const restoreListFocus = useCallback(() => {
    // A filtered action can remove its own card. Keep keyboard/mobile focus in
    // the visible collection instead of letting it fall back to the document.
    if (view !== "all") requestAnimationFrame(() => searchInputRef.current?.focus());
  }, [view]);

  const handleLater = useCallback((path: string) => {
    toggleWatchLater(path);
    restoreListFocus();
  }, [toggleWatchLater, restoreListFocus]);

  const handleWatched = useCallback((item: VideoItem, completed: boolean) => {
    markWatched(item, completed);
    restoreListFocus();
  }, [markWatched, restoreListFocus]);

  return (
    <div className="relative mx-auto flex max-w-[1200px] flex-col gap-6 pb-6 xl:flex-row xl:items-start" onKeyDown={(event) => { if (selectedMovie && event.key === "Escape") { event.stopPropagation(); closeDetails(); } }}>
      <div className={`@container min-w-0 flex-1 flex-col gap-4 sm:gap-6 ${selectedMovie ? "hidden xl:flex" : "flex"}`}>
        <header className="flex flex-wrap items-center justify-between gap-4">
          <h1 className="page-title">Библиотека</h1>
          <div className="flex flex-wrap items-center gap-2">
            <input ref={fileInputRef} type="file" className="hidden" accept=".mp4,.mkv,.avi,.mov" aria-label="Выберите видео" onChange={handleImport} disabled={isUploading || isYouTubeDownloading} />
            <Button id="import" ref={importButtonRef} className="shrink-0 px-3 sm:px-4" onClick={() => fileInputRef.current?.click()} disabled={isUploading || isYouTubeDownloading}><UploadCloud className="h-4 w-4" />{isUploading ? "Загрузка…" : "Загрузить файл"}</Button>
            <Button variant="outline" className="shrink-0 px-3 sm:px-4" aria-expanded={showYouTubeImport} aria-controls="youtube-import" onClick={openYouTubeImport} disabled={isUploading}><Youtube className="h-4 w-4" />YouTube</Button>
          </div>
        </header>

        {showYouTubeImport && <section id="youtube-import" aria-labelledby="youtube-import-title" className="surface space-y-4 p-4 sm:p-6">
          <div className="flex items-start justify-between gap-4">
            <div><h2 id="youtube-import-title" className="section-title flex items-center gap-2"><Youtube className="h-5 w-5 text-brand" />Загрузка с YouTube</h2><p className="page-description mt-2">Вставьте ссылку и выберите параметры. Готовый MP4 появится в общей библиотеке.</p></div>
            <Button type="button" variant="ghost" size="icon" aria-label="Закрыть загрузку с YouTube" className="-mr-2 -mt-2 text-content-muted" onClick={closeYouTubeImport} disabled={isYouTubeDownloading}><X className="h-4 w-4" /></Button>
          </div>
          {youtubeDownloadJob && <div className={`rounded-xl border p-3 ${youtubeDownloadJob.status === "failed" ? "border-destructive/30 bg-destructive/5" : "border-divider bg-layout"}`}>
            <div className="flex min-w-0 items-center justify-between gap-3 text-sm"><p role={youtubeDownloadJob.status === "failed" ? "alert" : "status"} className="min-w-0 break-words font-medium">{isYouTubeDownloading && <Loader2 aria-hidden="true" className="mr-2 inline h-4 w-4 animate-spin text-brand" />}{youTubeStatus}</p>{youtubeDownloadJob.status !== "failed" && <span className="shrink-0 tabular-nums text-brand">{youtubeDownloadJob.progress}%</span>}</div>
            {youtubeDownloadJob.status !== "failed" && <Progress label="Загрузка с YouTube" value={youtubeDownloadJob.progress}
              tone={youtubeDownloadJob.status === "complete" ? "success" : "primary"} className="mt-3" />}
            {youtubeDownloadJob.error && <p className="mt-2 whitespace-pre-line break-words text-xs leading-relaxed text-destructive">{youtubeDownloadJob.error}</p>}
          </div>}
          <YouTubeImportForm busy={isYouTubeDownloading} submit={handleYouTubeImport} upload={() => fileInputRef.current?.click()} />
        </section>}

        {isUploading && <section aria-label="Загрузка видео" className="surface p-4">
          <div className="mb-3 flex items-center justify-between gap-3 text-sm"><p role="status" className="min-w-0 break-words font-medium text-content">{uploadMessage || "Загрузка видео…"}</p><span className="shrink-0 tabular-nums text-brand">{uploadProgress}%</span></div>
          <Progress label="Ход загрузки" value={uploadProgress} />
        </section>}

        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-2">
            <div className="relative min-w-0 flex-1">
              <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-content-muted" />
              <label htmlFor="library-search" className="sr-only">Поиск по названию или папке</label>
              <Input id="library-search" ref={searchInputRef} type="search" placeholder="Найти видео или папку" value={searchQuery}
                onChange={event => setSearchQuery(event.target.value)}
                className={`pl-10 [&::-webkit-search-cancel-button]:appearance-none ${searchQuery ? "pr-11" : "pr-2"}`} />
              {searchQuery && <button type="button" aria-label="Очистить поиск" onClick={() => { setSearchQuery(""); searchInputRef.current?.focus(); }}
                className="icon-control absolute right-0 top-0 focus-visible:-outline-offset-4"><X className="size-4" /></button>}
            </div>
            <div className="relative flex size-11 shrink-0 items-center justify-center rounded-xl @max-[520px]:border @max-[520px]:border-input @max-[520px]:bg-panel @max-[520px]:focus-within:ring-2 @max-[520px]:focus-within:ring-ring @min-[520px]:w-auto">
              <ArrowDownWideNarrow aria-hidden="true" className={`pointer-events-none absolute size-5 @min-[520px]:hidden ${order === "recent" ? "text-content-muted" : "text-brand"}`} />
              <Select aria-label="Сортировка видео" title={sortLabels[order]} value={order} onChange={event => changeFilter("sort", event.target.value)}
                className="cursor-pointer @max-[520px]:absolute @max-[520px]:inset-0 @max-[520px]:p-0 @max-[520px]:opacity-0 @min-[520px]:w-auto">
                {Object.entries(sortLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
              </Select>
            </div>
          </div>
          <nav aria-label="Списки библиотеки" className="grid grid-cols-2 gap-2 @min-[640px]:flex @min-[640px]:flex-wrap @min-[640px]:gap-x-6 @min-[640px]:border-b @min-[640px]:border-divider">
            {views.map(tab => <button key={tab.value} type="button" aria-current={view === tab.value ? "page" : undefined}
              onClick={() => changeFilter("view", tab.value)}
              className={`focus-ring inline-flex min-h-11 items-center justify-between gap-1 rounded-xl bg-panel px-2 text-left text-[13px] font-medium transition-colors [overflow-wrap:anywhere] @min-[640px]:gap-2 @min-[640px]:rounded-none @min-[640px]:border-b-2 @min-[640px]:bg-transparent @min-[640px]:px-0 @min-[640px]:text-sm ${view === tab.value ? "border-primary text-brand @max-[640px]:bg-nav-active @max-[640px]:text-nav-ink" : "border-transparent text-content-muted hover:text-content"}`}>
              {tab.label}<span className="shrink-0 text-xs tabular-nums">{lists[tab.value].length}</span>
            </button>)}
          </nav>
          <p role="status" className={searchQuery.trim() ? "text-sm text-content-muted" : "sr-only"}>
            {isLibraryLoading ? "Загрузка библиотеки…" : `Найдено видео: ${filteredLibrary.length} из ${lists[view].length}`}
          </p>
        </div>

        {isLibraryLoading ? <div role="status" aria-label="Загрузка видео" className={mediaGridClass}>
          {Array.from({ length: 8 }, (_, index) => <div key={index} aria-hidden="true" className={`${mediaColumnClass} motion-safe:animate-pulse`}>
            <div className="mb-3 aspect-video rounded-xl bg-divider" />
            <div className="h-5 w-4/5 rounded bg-divider" /><div className="mt-2 h-4 w-3/5 rounded bg-divider" />
            <div className="mt-3 h-11 w-28 rounded-xl bg-divider" />
          </div>)}
        </div> : filteredLibrary.length === 0 ? <section className="surface flex min-h-80 flex-col items-center justify-center px-4 py-12 text-center">
          <span aria-hidden="true" className="mb-4 text-content-muted">{searchQuery.trim() ? <Search className="size-10" /> : <Film className="size-10" strokeWidth={1.5} />}</span>
          <h2 className="section-title">{searchQuery.trim() ? "Ничего не найдено" : view === "all" ? "В библиотеке пока нет видео" : "В этом списке пока нет видео"}</h2>
          <p className="page-description mt-2 max-w-sm">{searchQuery.trim() ? "Попробуйте другое название или имя папки." : views.find(tab => tab.value === view)?.empty}</p>
          {searchQuery.trim() ? <Button variant="outline" className="mt-6" onClick={() => { setSearchQuery(""); searchInputRef.current?.focus(); }}>Очистить поиск</Button>
            : view !== "all" ? <Button variant="outline" className="mt-6" onClick={() => setSearchParams({})}>Все видео</Button>
            : <div className="mt-6 flex w-full flex-col items-stretch justify-center gap-2 @min-[520px]:flex-row @min-[520px]:items-center">
              <Button onClick={() => fileInputRef.current?.click()} disabled={isUploading || isYouTubeDownloading}><UploadCloud className="size-4" />Загрузить файл</Button>
              <Button variant="outline" onClick={openYouTubeImport} disabled={isUploading}><Youtube className="size-4" />YouTube</Button>
              <Link to="/torrents" className={buttonVariants({ variant: "link" })}>Торренты<ArrowRight className="size-4" /></Link>
            </div>}
          {!searchQuery.trim() && view === "all" && <p className="mt-4 text-xs text-content-muted">YouTube · MP4, MKV, AVI, MOV</p>}
        </section> : <>
          <div className={mediaGridClass}>
            {filteredLibrary.slice(0, limit).map(({ video: item, title }) => (
              <LibraryCard key={`${item.path}:${item.modifiedAt}:${item.size}`} item={item} title={title}
                history={historyByPath.get(item.path)} later={laterPaths.has(item.path)} selected={selectedPath === item.path}
                startingPath={startingPath} onDetails={openDetails} onPlay={handlePlay}
                onLater={handleLater} onWatched={handleWatched} />
            ))}
          </div>
          {limit < filteredLibrary.length && <Button variant="outline" className="self-center" onClick={() => setLimit(n => n + PAGE_SIZE)}>
            Показать ещё {Math.min(PAGE_SIZE, filteredLibrary.length - limit)}
          </Button>}
        </>}
      </div>

      {selectedMovie && <section id="video-details" ref={detailRef} tabIndex={-1} aria-labelledby="video-details-title" className="surface focus-ring w-full shrink-0 scroll-mt-6 overflow-hidden xl:sticky xl:top-6 xl:max-h-[calc(100dvh-3rem)] xl:w-80 xl:overflow-y-auto 2xl:w-96">
        <div className="relative">
          <MediaFrame url={selectedMedia.details?.thumbnailUrl} loading={selectedMedia.loading} priority />
          <Button variant="ghost" className="absolute left-2 top-2 bg-black/70 text-white hover:bg-black/85 hover:text-white active:bg-black/85 xl:hidden" onClick={closeDetails}><ArrowLeft className="h-4 w-4" /> К библиотеке</Button>
          <Button variant="ghost" size="icon" aria-label="Закрыть сведения" className="absolute right-2 top-2 hidden bg-black/70 text-white hover:bg-black/85 hover:text-white active:bg-black/85 xl:flex" onClick={closeDetails}><X className="h-5 w-5" /></Button>
        </div>
        <div className="space-y-6 p-4 sm:p-6">
          <div><h2 id="video-details-title" className="text-xl font-semibold leading-7 tracking-tight [overflow-wrap:anywhere]">{getVideoTitle(selectedMovie.path)}</h2><p className="mt-2 break-all text-sm text-content-muted">{selectedMovie.path}</p></div>
          {selectedMedia.loading && <p role="status" className="text-sm text-content-muted">Загрузка технических сведений…</p>}
          {selectedMedia.error && <div role="status" className="space-y-2"><p className="break-words text-sm text-destructive">{selectedMedia.error}</p><Button variant="outline" onClick={selectedMedia.retry}>Повторить</Button></div>}
          <dl className="grid grid-cols-2 gap-4 border-y border-divider py-4 text-sm tabular-nums [overflow-wrap:anywhere]">
            <div><dt className="text-xs text-content-muted">Размер</dt><dd className="mt-1 font-medium">{formatBytes(selectedMovie.size)}</dd></div>
            <div><dt className="text-xs text-content-muted">Изменён</dt><dd className="mt-1 font-medium">{formatDate(selectedMovie.modifiedAt)}</dd></div>
            {selectedMedia.details && <>
              <div><dt className="text-xs text-content-muted">Длительность</dt><dd className="mt-1 font-medium">{selectedMedia.details.duration > 0 ? formatTime(selectedMedia.details.duration) : "Неизвестна"}</dd></div>
              <div><dt className="text-xs text-content-muted">Разрешение</dt><dd className="mt-1 font-medium">{selectedMedia.details.width > 0 && selectedMedia.details.height > 0 ? `${selectedMedia.details.width} × ${selectedMedia.details.height}` : "Неизвестно"}</dd></div>
              <div><dt className="text-xs text-content-muted">Видеокодек</dt><dd className="mt-1 break-words font-medium">{selectedMedia.details.videoCodec || "Неизвестен"}</dd></div>
              <div><dt className="text-xs text-content-muted">Контейнер</dt><dd className="mt-1 font-medium">{selectedMovie.path.split(".").pop()?.toUpperCase() || "Неизвестен"}</dd></div>
            </>}
            {selectedHistory && <div className="col-span-2"><dt className="text-xs text-content-muted">Позиция просмотра</dt><dd className="mt-1 font-medium text-content">{formatTime(selectedHistory.currentTime)}{selectedHistory.duration > 0 ? ` / ${formatTime(selectedHistory.duration)}` : ""}</dd></div>}
          </dl>
          {selectedMedia.details && <div className="space-y-4 text-sm">
            <div><h3 className="font-semibold">Звуковые дорожки</h3>{selectedMedia.details.audioTracks.length ? <ul className="mt-2 space-y-2">{selectedMedia.details.audioTracks.map(track => <li key={track.index} className="break-words text-content-muted [overflow-wrap:anywhere]">#{track.index} · {[track.title, track.language, track.codec, track.channels > 0 ? `${track.channels} кан.` : "", track.isDefault ? "по умолчанию" : ""].filter(Boolean).join(" · ") || "Без описания"}</li>)}</ul> : <p className="mt-1 text-content-muted">Нет звуковых дорожек.</p>}</div>
            <div><h3 className="font-semibold">Субтитры</h3>{selectedMedia.details.subtitleTracks.length ? <ul className="mt-2 space-y-2">{selectedMedia.details.subtitleTracks.map(track => <li key={track.index} className="break-words text-content-muted [overflow-wrap:anywhere]">#{track.index} · {[track.title, track.language, track.codec, track.kind === "bitmap" ? "графические" : "текстовые", track.isDefault ? "по умолчанию" : ""].filter(Boolean).join(" · ")}</li>)}</ul> : <p className="mt-1 text-content-muted">Нет встроенных субтитров.</p>}</div>
          </div>}
          <div className="flex flex-col gap-2">
            <Button variant="outline" className="whitespace-normal aria-pressed:bg-nav-active aria-pressed:text-nav-ink" aria-pressed={laterPaths.has(selectedMovie.path)} onClick={() => toggleWatchLater(selectedMovie.path)}><Bookmark aria-hidden="true" className="h-4 w-4 shrink-0" />{laterPaths.has(selectedMovie.path) ? "Убрать из «Смотреть позже»" : "Смотреть позже"}</Button>
            <Button variant="outline" className="whitespace-normal aria-pressed:bg-nav-active aria-pressed:text-nav-ink" aria-pressed={selectedHistory?.completed === true} onClick={() => markWatched(selectedMovie, selectedHistory?.completed !== true)}><Check aria-hidden="true" className="h-4 w-4 shrink-0" />{selectedHistory?.completed ? "Снять отметку «Просмотрено»" : "Отметить просмотренным"}</Button>
          </div>
          <div className="flex flex-wrap gap-3"><Button className="flex-1" onClick={() => void handlePlay(selectedMovie)} disabled={isDeleting || startingPath !== null}>{startingPath === selectedMovie.path ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}{canResume ? "Продолжить" : "Смотреть"}</Button><Button variant="outline" size="icon" aria-label={isDeleting ? "Удаляем видео" : "Удалить видео"} className="text-destructive hover:bg-destructive/10 hover:text-destructive" onClick={() => void handleDelete()} disabled={isDeleting}><Trash2 className="h-4 w-4" /></Button></div>
        </div>
      </section>}
    </div>
  );
}
