import { useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import type { LucideIcon } from "lucide-react";
import {
  ArrowLeft,
  Check,
  ChevronRight,
  Clock3,
  Copy,
  Film,
  Folder,
  Grid3X3,
  HardDrive,
  LayoutPanelLeft,
  List,
  MoreHorizontal,
  Moon,
  Play,
  Search,
  SlidersHorizontal,
  Sparkles,
  Sun,
  UploadCloud,
  Youtube,
} from "lucide-react";
import { Brand } from "../components/Brand";
import { Button } from "../components/ui/button";
import { useAppContext } from "../contexts/AppContext";
import { cn } from "../lib/utils";

type VariantID = "cinema" | "shelves" | "catalog" | "split";

type DemoVideo = {
  id: string;
  title: string;
  originalName: string;
  year: string;
  duration: string;
  size: string;
  format: string;
  folder: string;
  added: string;
  progress: number;
  monogram: string;
  art: string;
};

type PreviewProps = {
  videos: DemoVideo[];
  selected: DemoVideo;
  query: string;
  onQuery: (query: string) => void;
  onSelect: (video: DemoVideo) => void;
  onAction: (label: string, video?: DemoVideo) => void;
};

type Concept = {
  id: VariantID;
  number: string;
  name: string;
  short: string;
  description: string;
  bestFor: string;
  tradeoff: string;
  icon: LucideIcon;
};

const demoVideos: DemoVideo[] = [
  {
    id: "grand-budapest",
    title: "Отель «Гранд Будапешт»",
    originalName: "The.Grand.Budapest.Hotel.2014.1080p.BluRay.2xRus.Eng.HDCUB-SbR.mkv",
    year: "2014",
    duration: "1:39:55",
    size: "4.1 GB",
    format: "1080p",
    folder: "Фильмы / Избранное",
    added: "сегодня",
    progress: 42,
    monogram: "GB",
    art: "linear-gradient(145deg, #7d2144 0%, #c94f72 42%, #e7ae8f 100%)",
  },
  {
    id: "blade-runner",
    title: "Бегущий по лезвию 2049",
    originalName: "Blade.Runner.2049.2017.2160p.UHD.BluRay.HDR.mkv",
    year: "2017",
    duration: "2:43:27",
    size: "18.6 GB",
    format: "4K HDR",
    folder: "Фильмы / Sci-Fi",
    added: "вчера",
    progress: 0,
    monogram: "2049",
    art: "linear-gradient(145deg, #12263a 0%, #155e75 46%, #e8753d 100%)",
  },
  {
    id: "spirited-away",
    title: "Унесённые призраками",
    originalName: "Spirited.Away.2001.1080p.BluRay.x264.mkv",
    year: "2001",
    duration: "2:04:32",
    size: "6.8 GB",
    format: "1080p",
    folder: "Анимация",
    added: "12 сентября",
    progress: 100,
    monogram: "千",
    art: "linear-gradient(145deg, #123c44 0%, #3d8f85 48%, #e1b866 100%)",
  },
  {
    id: "dune-two",
    title: "Дюна: Часть вторая",
    originalName: "Dune.Part.Two.2024.1080p.WEB-DL.DDP5.1.H.264.mkv",
    year: "2024",
    duration: "2:46:12",
    size: "9.4 GB",
    format: "1080p",
    folder: "Фильмы / Новинки",
    added: "9 сентября",
    progress: 14,
    monogram: "D II",
    art: "linear-gradient(145deg, #33231d 0%, #9d5b38 48%, #d8a562 100%)",
  },
  {
    id: "lucky",
    title: "Lucky — Сезон 1, серия 1",
    originalName: "Lucky.S01E01.WEB-DLRip.x264.seleZen.mkv",
    year: "2026",
    duration: "52:18",
    size: "1.7 GB",
    format: "1080p",
    folder: "Сериалы / Lucky / Сезон 1",
    added: "7 сентября",
    progress: 67,
    monogram: "L01",
    art: "linear-gradient(145deg, #202237 0%, #56508d 48%, #b586b5 100%)",
  },
  {
    id: "angel-heart",
    title: "Сердце ангела — Серия 1",
    originalName: "Реалити шоу «Сердце ангела». Серия 1 [2EommMC4VOM].mp4",
    year: "2026",
    duration: "48:07",
    size: "1.6 GB",
    format: "1080p",
    folder: "YouTube",
    added: "2 сентября",
    progress: 0,
    monogram: "CA",
    art: "linear-gradient(145deg, #291d37 0%, #703c79 48%, #e46d87 100%)",
  },
];

const concepts: Concept[] = [
  {
    id: "cinema",
    number: "01",
    name: "Киносетка",
    short: "Обложка, быстрый запуск и прогресс",
    description: "Горизонтальные карточки дают видео правильные пропорции и превращают библиотеку в личный стриминг-сервис.",
    bestFor: "Небольшая и средняя коллекция, просмотр с дивана",
    tradeoff: "Меньше файлов помещается на одном экране",
    icon: Grid3X3,
  },
  {
    id: "shelves",
    number: "02",
    name: "Постерные полки",
    short: "Категории и вертикальные постеры",
    description: "Знакомая модель онлайн-кинотеатров: продолжить просмотр, новинки и подборки прокручиваются отдельными рядами.",
    bestFor: "Визуальный выбор и коллекции по жанрам",
    tradeoff: "Нужны качественные постеры и метаданные",
    icon: Film,
  },
  {
    id: "catalog",
    number: "03",
    name: "Каталог",
    short: "Максимум файлов и метаданных",
    description: "Плотный список для тех, кто хранит сотни видео и выбирает по папке, размеру, формату или дате.",
    bestFor: "Большая библиотека и управление файлами",
    tradeoff: "Менее эмоциональный, более утилитарный вид",
    icon: List,
  },
  {
    id: "split",
    number: "04",
    name: "Фокус + детали",
    short: "Навигация слева, выбранное видео справа",
    description: "Карточка деталей всегда остаётся на экране: название, прогресс и главное действие доступны без отдельного перехода.",
    bestFor: "Desktop и частая работа с отдельными файлами",
    tradeoff: "На мобильном превращается в последовательный экран",
    icon: LayoutPanelLeft,
  },
];

function progressLabel(video: DemoVideo) {
  if (video.progress >= 98) return "Просмотрено";
  if (video.progress > 0) return `Продолжить · ${video.progress}%`;
  return "Не просмотрено";
}

function Artwork({ video, ratio = "video", className }: { video: DemoVideo; ratio?: "video" | "poster" | "wide"; className?: string }) {
  return (
    <div
      className={cn(
        "relative isolate overflow-hidden bg-slate-900 text-white",
        ratio === "video" && "aspect-video",
        ratio === "poster" && "aspect-[2/3]",
        ratio === "wide" && "aspect-[2.15/1]",
        className,
      )}
      style={{ background: video.art }}
    >
      <div className="absolute -right-[18%] -top-[12%] h-[65%] w-[65%] rounded-full border border-white/25 bg-white/10" />
      <div className="absolute -bottom-[24%] -left-[10%] h-[65%] w-[75%] rotate-[-12deg] rounded-[45%] border border-white/15 bg-black/15" />
      <div className="absolute inset-0 bg-gradient-to-t from-black/75 via-black/5 to-white/5" />
      <span className={cn("absolute font-black tracking-[-0.08em] text-white/90", ratio === "poster" ? "left-4 top-5 text-4xl" : "left-5 top-5 text-5xl")}>{video.monogram}</span>
      <div className="absolute inset-x-4 bottom-4">
        <p className={cn("font-bold leading-tight", ratio === "poster" ? "text-sm" : "text-base")}>{video.title}</p>
        <p className="mt-1 text-[10px] font-semibold uppercase tracking-[0.14em] text-white/60">{video.year} · {video.format}</p>
      </div>
    </div>
  );
}

function ProgressLine({ value, className }: { value: number; className?: string }) {
  if (value <= 0 || value >= 98) return null;
  return <div className={cn("h-1 overflow-hidden rounded-full bg-divider", className)}><div className="h-full rounded-full bg-primary" style={{ width: `${value}%` }} /></div>;
}

function SearchField({ value, onChange, compact = false }: { value: string; onChange: (value: string) => void; compact?: boolean }) {
  return (
    <label className={cn("relative block min-w-0", compact ? "w-full sm:w-56" : "w-full sm:w-72")}>
      <span className="sr-only">Найти видео</span>
      <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-content-muted" />
      <input
        type="search"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder="Найти видео…"
        className="h-10 w-full rounded-xl border border-divider bg-panel pl-9 pr-3 text-sm text-content outline-none placeholder:text-content-muted focus:border-primary focus:ring-2 focus:ring-primary/15"
      />
    </label>
  );
}

function LibraryToolbar({ query, onQuery, onAction, compact = false }: Pick<PreviewProps, "query" | "onQuery" | "onAction"> & { compact?: boolean }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-4">
      <div>
        <p className="text-xs font-semibold uppercase tracking-[0.12em] text-brand">Моя коллекция</p>
        <h2 className={cn("mt-1 font-bold tracking-tight text-content", compact ? "text-xl" : "text-2xl sm:text-3xl")}>Библиотека</h2>
      </div>
      <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:flex-nowrap">
        <SearchField value={query} onChange={onQuery} compact />
        <button type="button" onClick={() => onAction("Открыть импорт")} className="inline-flex h-10 items-center gap-2 rounded-xl bg-primary px-4 text-sm font-semibold text-white shadow-sm shadow-primary/20 hover:bg-primary/90"><UploadCloud className="h-4 w-4" />Добавить</button>
      </div>
    </div>
  );
}

function EmptySearch() {
  return (
    <div className="flex min-h-64 flex-col items-center justify-center rounded-3xl border border-dashed border-divider bg-panel/60 px-6 text-center">
      <Search className="h-9 w-9 text-content-muted" />
      <h3 className="mt-4 font-bold">Ничего не найдено</h3>
      <p className="mt-1 text-sm text-content-muted">Попробуйте изменить запрос.</p>
    </div>
  );
}

function CinemaPreview(props: PreviewProps) {
  const featured = props.videos[0];
  return (
    <div className="space-y-7">
      <LibraryToolbar query={props.query} onQuery={props.onQuery} onAction={props.onAction} />
      {props.videos.length === 0 ? <EmptySearch /> : <>
        {featured && <section className="relative overflow-hidden rounded-[28px] bg-slate-950 text-white shadow-xl">
          <Artwork video={featured} ratio="wide" className="min-h-64 opacity-75" />
          <div className="absolute inset-0 flex items-end bg-gradient-to-r from-black/90 via-black/45 to-transparent p-6 sm:p-8">
            <div className="max-w-lg">
              <p className="text-xs font-bold uppercase tracking-[0.16em] text-blue-300">Продолжить просмотр</p>
              <h3 className="mt-2 text-2xl font-bold tracking-tight sm:text-3xl">{featured.title}</h3>
              <p className="mt-2 text-sm text-white/65">{featured.year} · {featured.duration} · {featured.format}</p>
              <div className="mt-5 flex items-center gap-3">
                <button type="button" onClick={() => props.onAction("Продолжить просмотр", featured)} className="inline-flex h-11 items-center gap-2 rounded-xl bg-white px-5 text-sm font-bold text-slate-950 hover:bg-blue-50"><Play className="h-4 w-4 fill-current" />Продолжить</button>
                <button type="button" onClick={() => props.onSelect(featured)} className="inline-flex h-11 items-center rounded-xl border border-white/20 bg-white/10 px-4 text-sm font-semibold backdrop-blur hover:bg-white/15">Подробнее</button>
              </div>
            </div>
          </div>
          <ProgressLine value={featured.progress} className="absolute inset-x-0 bottom-0 rounded-none bg-white/15" />
        </section>}
        <section>
          <div className="mb-4 flex items-center justify-between"><div><h3 className="text-lg font-bold">Все видео</h3><p className="mt-1 text-xs text-content-muted">{props.videos.length} объектов · недавно добавленные первыми</p></div><button type="button" onClick={() => props.onAction("Открыть фильтры")} className="inline-flex h-9 items-center gap-2 rounded-xl border border-divider bg-panel px-3 text-xs font-semibold"><SlidersHorizontal className="h-3.5 w-3.5" />Фильтры</button></div>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {props.videos.map((video) => <button key={video.id} type="button" onClick={() => props.onSelect(video)} className="group overflow-hidden rounded-2xl border border-divider bg-panel text-left shadow-sm transition hover:-translate-y-0.5 hover:border-primary/40 hover:shadow-lg">
              <div className="relative"><Artwork video={video} /><span className="absolute right-3 top-3 flex h-9 w-9 items-center justify-center rounded-full bg-black/45 text-white opacity-100 backdrop-blur transition sm:opacity-0 sm:group-hover:opacity-100"><Play className="h-4 w-4 fill-current" /></span><ProgressLine value={video.progress} className="absolute inset-x-0 bottom-0 rounded-none bg-black/25" /></div>
              <div className="p-4"><h4 className="line-clamp-1 font-bold">{video.title}</h4><div className="mt-2 flex items-center justify-between gap-3 text-xs text-content-muted"><span>{video.year} · {video.duration}</span><span className="rounded-md bg-layout px-2 py-1 font-semibold">{video.format}</span></div><p className="mt-3 text-xs font-semibold text-brand">{progressLabel(video)}</p></div>
            </button>)}
          </div>
        </section>
      </>}
    </div>
  );
}

function ShelvesPreview(props: PreviewProps) {
  const continueWatching = props.videos.filter((video) => video.progress > 0 && video.progress < 98);
  const rows = [
    { title: "Продолжить просмотр", videos: continueWatching.length ? continueWatching : props.videos.slice(0, 3) },
    { title: "Недавно добавленные", videos: props.videos },
  ];
  return (
    <div className="space-y-8">
      <LibraryToolbar query={props.query} onQuery={props.onQuery} onAction={props.onAction} />
      {props.videos.length === 0 ? <EmptySearch /> : rows.map((row) => <section key={row.title}>
        <div className="mb-4 flex items-center justify-between"><div><h3 className="text-lg font-bold">{row.title}</h3><p className="mt-1 text-xs text-content-muted">Листайте горизонтально</p></div><button type="button" onClick={() => props.onAction(`Показать все: ${row.title}`)} className="inline-flex items-center gap-1 text-xs font-semibold text-brand">Все <ChevronRight className="h-4 w-4" /></button></div>
        <div className="no-scrollbar flex snap-x gap-4 overflow-x-auto pb-3">
          {row.videos.map((video) => <button key={`${row.title}-${video.id}`} type="button" onClick={() => props.onSelect(video)} className="group w-40 shrink-0 snap-start text-left sm:w-48">
            <div className="relative overflow-hidden rounded-2xl border border-white/5 shadow-md transition group-hover:-translate-y-1 group-hover:shadow-xl"><Artwork video={video} ratio="poster" /><span className="absolute bottom-3 right-3 flex h-10 w-10 items-center justify-center rounded-full bg-white text-slate-950 shadow-lg opacity-100 transition sm:opacity-0 sm:group-hover:opacity-100"><Play className="h-4 w-4 fill-current" /></span><ProgressLine value={video.progress} className="absolute inset-x-2 bottom-2 bg-black/30" /></div>
            <h4 className="mt-3 line-clamp-1 text-sm font-bold">{video.title}</h4><p className="mt-1 text-xs text-content-muted">{video.year} · {video.duration}</p>
          </button>)}
        </div>
      </section>)}
      <div className="rounded-2xl border border-dashed border-divider bg-panel/50 p-4 text-xs leading-relaxed text-content-muted"><Sparkles className="mr-2 inline h-4 w-4 text-brand" />Этот вариант раскрывается после автоматической генерации постеров и категорий. Без обложек он потеряет основное преимущество.</div>
    </div>
  );
}

function CatalogPreview(props: PreviewProps) {
  return (
    <div className="space-y-5">
      <LibraryToolbar query={props.query} onQuery={props.onQuery} onAction={props.onAction} compact />
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-divider bg-panel p-3">
        <div className="flex flex-wrap gap-2">{["Все", "Фильмы", "Сериалы", "YouTube"].map((filter, index) => <button key={filter} type="button" onClick={() => props.onAction(`Фильтр: ${filter}`)} className={cn("h-8 rounded-lg px-3 text-xs font-semibold", index === 0 ? "bg-content text-layout" : "bg-layout text-content-muted hover:text-content")}>{filter}</button>)}</div>
        <button type="button" onClick={() => props.onAction("Сортировка по дате")} className="inline-flex h-8 items-center gap-2 rounded-lg px-2 text-xs font-semibold text-content-muted"><SlidersHorizontal className="h-3.5 w-3.5" />Сначала новые</button>
      </div>
      {props.videos.length === 0 ? <EmptySearch /> : <div className="overflow-hidden rounded-2xl border border-divider bg-panel">
        <div className="hidden grid-cols-[minmax(0,2.2fr)_110px_100px_90px_110px_44px] gap-4 border-b border-divider bg-layout px-4 py-3 text-[10px] font-bold uppercase tracking-[0.1em] text-content-muted md:grid"><span>Название</span><span>Прогресс</span><span>Формат</span><span>Размер</span><span>Добавлено</span><span /></div>
        {props.videos.map((video) => <button key={video.id} type="button" onClick={() => props.onSelect(video)} className={cn("grid w-full grid-cols-[64px_minmax(0,1fr)_36px] items-center gap-3 border-b border-divider px-3 py-3 text-left last:border-0 hover:bg-panel-hover md:grid-cols-[minmax(0,2.2fr)_110px_100px_90px_110px_44px] md:gap-4 md:px-4", props.selected.id === video.id && "bg-primary/5")}>
          <div className="contents"><Artwork video={video} className="w-16 shrink-0 rounded-lg md:hidden" /><div className="min-w-0"><p className="truncate text-sm font-bold">{video.title}</p><p className="mt-1 truncate text-[11px] text-content-muted">{video.originalName}</p><p className="mt-1 flex items-center gap-1 text-[10px] text-content-muted md:hidden"><Folder className="h-3 w-3" />{video.folder}</p></div></div>
          <div className="hidden md:block"><p className="text-xs font-semibold">{progressLabel(video)}</p><ProgressLine value={video.progress} className="mt-2" /></div>
          <span className="hidden text-xs text-content-muted md:block">{video.format}</span><span className="hidden text-xs text-content-muted md:block">{video.size}</span><span className="hidden text-xs text-content-muted md:block">{video.added}</span>
          <span className="flex h-9 w-9 items-center justify-center rounded-full text-content-muted hover:bg-layout hover:text-content"><MoreHorizontal className="h-4 w-4" /></span>
        </button>)}
      </div>}
      <p className="text-xs text-content-muted">Плотность можно переключать между комфортной и компактной без смены структуры.</p>
    </div>
  );
}

function SplitPreview(props: PreviewProps) {
  return (
    <div className="space-y-5">
      <LibraryToolbar query={props.query} onQuery={props.onQuery} onAction={props.onAction} compact />
      {props.videos.length === 0 ? <EmptySearch /> : <div className="grid min-h-[620px] overflow-hidden rounded-[28px] border border-divider bg-panel lg:grid-cols-[minmax(300px,0.8fr)_minmax(0,1.4fr)]">
        <section className="border-b border-divider lg:border-b-0 lg:border-r">
          <div className="flex items-center justify-between border-b border-divider p-4"><div><h3 className="font-bold">Все видео</h3><p className="mt-1 text-xs text-content-muted">{props.videos.length} объектов</p></div><button type="button" onClick={() => props.onAction("Открыть фильтры")} className="flex h-9 w-9 items-center justify-center rounded-xl bg-layout text-content-muted"><SlidersHorizontal className="h-4 w-4" /></button></div>
          <div className="max-h-[560px] overflow-y-auto p-2">{props.videos.map((video) => <button key={video.id} type="button" onClick={() => props.onSelect(video)} className={cn("flex w-full items-center gap-3 rounded-2xl p-2.5 text-left transition", props.selected.id === video.id ? "bg-primary text-white shadow-md shadow-primary/20" : "hover:bg-layout")}>
            <Artwork video={video} className="w-24 shrink-0 rounded-xl" /><div className="min-w-0 flex-1"><p className="line-clamp-2 text-sm font-bold leading-5">{video.title}</p><p className={cn("mt-1 text-xs", props.selected.id === video.id ? "text-white/65" : "text-content-muted")}>{video.year} · {video.duration}</p><ProgressLine value={video.progress} className={cn("mt-2", props.selected.id === video.id && "bg-white/20 [&>div]:bg-white")} /></div><ChevronRight className={cn("h-4 w-4 shrink-0", props.selected.id === video.id ? "text-white" : "text-content-muted")} />
          </button>)}</div>
        </section>
        <section className="flex min-w-0 flex-col">
          <Artwork video={props.selected} ratio="wide" className="min-h-64" />
          <div className="flex flex-1 flex-col p-6 sm:p-8"><div className="flex flex-wrap items-start justify-between gap-4"><div className="min-w-0"><p className="text-xs font-bold uppercase tracking-[0.12em] text-brand">{props.selected.format} · {props.selected.year}</p><h3 className="mt-2 text-2xl font-bold tracking-tight sm:text-3xl">{props.selected.title}</h3><p className="mt-2 break-all text-xs leading-relaxed text-content-muted">{props.selected.originalName}</p></div><button type="button" onClick={() => props.onAction("Дополнительные действия", props.selected)} className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-divider"><MoreHorizontal className="h-4 w-4" /></button></div>
            <div className="mt-6 grid grid-cols-2 gap-3 text-sm sm:grid-cols-4"><div className="rounded-2xl bg-layout p-3"><Clock3 className="h-4 w-4 text-content-muted" /><p className="mt-2 font-bold">{props.selected.duration}</p></div><div className="rounded-2xl bg-layout p-3"><HardDrive className="h-4 w-4 text-content-muted" /><p className="mt-2 font-bold">{props.selected.size}</p></div><div className="col-span-2 rounded-2xl bg-layout p-3"><Folder className="h-4 w-4 text-content-muted" /><p className="mt-2 truncate font-bold">{props.selected.folder}</p></div></div>
            <div className="mt-auto pt-7"><p className="mb-2 text-xs font-semibold text-content-muted">{progressLabel(props.selected)}</p><ProgressLine value={props.selected.progress} className="mb-4 h-1.5" /><button type="button" onClick={() => props.onAction(props.selected.progress > 0 ? "Продолжить просмотр" : "Смотреть", props.selected)} className="inline-flex h-12 w-full items-center justify-center gap-2 rounded-xl bg-primary px-6 text-sm font-bold text-white shadow-md shadow-primary/20 hover:bg-primary/90"><Play className="h-4 w-4 fill-current" />{props.selected.progress > 0 && props.selected.progress < 98 ? "Продолжить просмотр" : "Смотреть"}</button></div>
          </div>
        </section>
      </div>}
    </div>
  );
}

const previews: Record<VariantID, (props: PreviewProps) => React.ReactNode> = {
  cinema: (props) => <CinemaPreview {...props} />,
  shelves: (props) => <ShelvesPreview {...props} />,
  catalog: (props) => <CatalogPreview {...props} />,
  split: (props) => <SplitPreview {...props} />,
};

export function LibraryDesignLabPage() {
  const { theme, setTheme } = useAppContext();
  const [params, setParams] = useSearchParams();
  const requestedVariant = params.get("variant") as VariantID | null;
  const variant: VariantID = concepts.some((concept) => concept.id === requestedVariant) ? requestedVariant! : "cinema";
  const [query, setQuery] = useState("");
  const [selectedID, setSelectedID] = useState(demoVideos[0].id);
  const [copied, setCopied] = useState(false);
  const [actionNotice, setActionNotice] = useState("");
  const concept = concepts.find((item) => item.id === variant) || concepts[0];
  const filtered = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase("ru");
    if (!normalized) return demoVideos;
    return demoVideos.filter((video) => `${video.title} ${video.originalName} ${video.folder}`.toLocaleLowerCase("ru").includes(normalized));
  }, [query]);
  const selected = filtered.find((video) => video.id === selectedID) || filtered[0] || demoVideos[0];
  const Preview = previews[variant];

  const chooseVariant = (id: VariantID) => {
    const next = new URLSearchParams(params);
    next.set("variant", id);
    setParams(next, { replace: true });
    setActionNotice("");
  };
  const copyVariantLink = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setActionNotice("Не удалось скопировать ссылку. Скопируйте адрес из строки браузера.");
    }
  };
  const runAction = (label: string, video?: DemoVideo) => {
    setActionNotice(`${label}${video ? `: ${video.title}` : ""}. Это интерактивный дизайн-прототип, медиатека не изменена.`);
  };

  return (
    <div className="min-h-screen bg-layout text-content">
      <header className="sticky top-0 z-40 border-b border-divider bg-panel/90 backdrop-blur-xl">
        <div className="mx-auto flex max-w-[1480px] items-center justify-between gap-4 px-4 py-3 sm:px-6 lg:px-8">
          <div className="flex min-w-0 items-center gap-4"><Brand size="sm" /><span className="hidden h-7 w-px bg-divider sm:block" /><div className="hidden sm:block"><p className="text-xs font-bold">Library Design Lab</p><p className="text-[10px] text-content-muted">Временная страница концептов</p></div></div>
          <div className="flex items-center gap-2"><Link to="/library" className="inline-flex h-10 items-center gap-2 rounded-xl border border-divider bg-panel px-3 text-xs font-semibold hover:bg-panel-hover"><ArrowLeft className="h-4 w-4" /><span className="hidden sm:inline">Текущая библиотека</span></Link><button type="button" onClick={() => setTheme(theme === "dark" ? "light" : "dark")} aria-label={theme === "dark" ? "Включить светлую тему" : "Включить тёмную тему"} className="flex h-10 w-10 items-center justify-center rounded-xl border border-divider bg-panel hover:bg-panel-hover">{theme === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}</button></div>
        </div>
      </header>

      <main className="mx-auto max-w-[1480px] px-4 py-10 sm:px-6 lg:px-8 lg:py-14">
        <section className="grid items-end gap-8 lg:grid-cols-[minmax(0,1.3fr)_minmax(320px,0.7fr)]">
          <div><div className="inline-flex items-center gap-2 rounded-full border border-primary/15 bg-primary/10 px-3 py-1.5 text-xs font-bold text-brand"><Sparkles className="h-3.5 w-3.5" />4 направления для сравнения</div><h1 className="mt-5 max-w-4xl text-4xl font-extrabold tracking-[-0.045em] sm:text-5xl lg:text-6xl">Как может выглядеть новая библиотека</h1><p className="mt-5 max-w-3xl text-base leading-8 text-content-muted sm:text-lg">Одинаковые видео показаны в четырёх интерфейсах. Переключайте варианты, используйте поиск, выбирайте карточки и проверяйте обе темы.</p><div className="mt-6 flex flex-wrap gap-2">{["Длинные названия", "Прогресс просмотра", "Desktop + mobile", "Светлая и тёмная темы"].map((goal) => <span key={goal} className="rounded-full border border-divider bg-panel px-3 py-1.5 text-xs font-semibold text-content-muted">{goal}</span>)}</div></div>
          <aside className="rounded-3xl border border-primary/20 bg-primary p-6 text-white shadow-xl shadow-primary/15"><p className="text-xs font-bold uppercase tracking-[0.16em] text-white/65">Рекомендация</p><h2 className="mt-3 text-xl font-bold">Киносетка + режим каталога</h2><p className="mt-3 text-sm leading-6 text-white/75">Киносетка должна стать основным видом. Плотный каталог — переключаемым режимом для больших коллекций и управления файлами.</p></aside>
        </section>

        <section className="mt-12" aria-labelledby="concept-heading">
          <div className="mb-5 flex items-end justify-between gap-4"><div><p className="text-xs font-bold uppercase tracking-[0.14em] text-content-muted">Направления</p><h2 id="concept-heading" className="mt-2 text-2xl font-bold tracking-tight">Выберите вариант</h2></div><p className="hidden text-xs text-content-muted sm:block">Выбор сохраняется в ссылке</p></div>
          <div role="tablist" aria-label="Варианты дизайна библиотеки" className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">{concepts.map((item) => { const Icon = item.icon; const active = item.id === variant; return <button key={item.id} type="button" role="tab" aria-selected={active} onClick={() => chooseVariant(item.id)} className={cn("group min-h-40 rounded-3xl border p-5 text-left transition", active ? "border-primary bg-primary text-white shadow-lg shadow-primary/15" : "border-divider bg-panel hover:-translate-y-0.5 hover:border-primary/35 hover:shadow-md")}><div className="flex items-start justify-between"><span className={cn("flex h-11 w-11 items-center justify-center rounded-2xl", active ? "bg-white/15" : "bg-layout text-brand")}><Icon className="h-5 w-5" /></span><span className={cn("text-xs font-bold", active ? "text-white/60" : "text-content-muted")}>{item.number}</span></div><h3 className="mt-5 font-bold">{item.name}</h3><p className={cn("mt-1.5 text-xs leading-5", active ? "text-white/70" : "text-content-muted")}>{item.short}</p></button>; })}</div>
        </section>

        <section className="mt-8 overflow-hidden rounded-[36px] border border-divider bg-panel shadow-xl shadow-black/[0.04]" aria-labelledby="preview-heading">
          <div className="border-b border-divider p-5 sm:p-7"><div className="flex flex-wrap items-start justify-between gap-5"><div className="max-w-3xl"><div className="flex items-center gap-2"><span className="rounded-lg bg-primary/10 px-2 py-1 text-[10px] font-bold text-brand">ВАРИАНТ {concept.number}</span><span className="text-xs text-content-muted">Live prototype</span></div><h2 id="preview-heading" className="mt-3 text-2xl font-bold tracking-tight sm:text-3xl">{concept.name}</h2><p className="mt-2 text-sm leading-6 text-content-muted">{concept.description}</p></div><Button variant="outline" onClick={() => void copyVariantLink()} className="h-10 rounded-xl border-divider"><Copy className="h-4 w-4" />{copied ? "Ссылка скопирована" : "Скопировать вариант"}</Button></div><div className="mt-5 grid gap-3 sm:grid-cols-2"><div className="rounded-2xl bg-layout p-4"><p className="text-[10px] font-bold uppercase tracking-[0.12em] text-success">Лучше всего</p><p className="mt-1.5 text-sm font-semibold">{concept.bestFor}</p></div><div className="rounded-2xl bg-layout p-4"><p className="text-[10px] font-bold uppercase tracking-[0.12em] text-content-muted">Компромисс</p><p className="mt-1.5 text-sm font-semibold">{concept.tradeoff}</p></div></div></div>
          <div role="tabpanel" className="bg-layout p-3 sm:p-5 lg:p-8"><div className="mx-auto max-w-7xl rounded-[28px] border border-divider bg-layout p-4 sm:p-6 lg:p-8"><Preview videos={filtered} selected={selected} query={query} onQuery={setQuery} onSelect={(video) => { setSelectedID(video.id); setActionNotice(`Выбрано: ${video.title}`); }} onAction={runAction} /></div></div>
        </section>

        <section className="mt-12" aria-labelledby="comparison-heading"><div><p className="text-xs font-bold uppercase tracking-[0.14em] text-content-muted">Сравнение</p><h2 id="comparison-heading" className="mt-2 text-2xl font-bold tracking-tight">Что выбирать дальше</h2></div><div className="mt-5 overflow-hidden rounded-3xl border border-divider bg-panel"><div className="hidden grid-cols-[1.2fr_1fr_1fr_1fr] border-b border-divider bg-layout px-5 py-3 text-[10px] font-bold uppercase tracking-[0.1em] text-content-muted md:grid"><span>Вариант</span><span>Скорость выбора</span><span>Плотность</span><span>Зависимость от постеров</span></div>{[
          ["Киносетка", "Высокая", "Средняя", "Средняя"],
          ["Постерные полки", "Высокая", "Низкая", "Высокая"],
          ["Каталог", "Средняя", "Высокая", "Низкая"],
          ["Фокус + детали", "Высокая", "Средняя", "Средняя"],
        ].map((row, index) => <div key={row[0]} className="grid gap-2 border-b border-divider px-5 py-4 text-sm last:border-0 md:grid-cols-[1.2fr_1fr_1fr_1fr] md:items-center"><span className="font-bold">{index + 1}. {row[0]}</span><span><span className="mr-2 text-[10px] font-bold uppercase text-content-muted md:hidden">Выбор</span>{row[1]}</span><span><span className="mr-2 text-[10px] font-bold uppercase text-content-muted md:hidden">Плотность</span>{row[2]}</span><span><span className="mr-2 text-[10px] font-bold uppercase text-content-muted md:hidden">Постеры</span>{row[3]}</span></div>)}</div></section>

        <footer className="mt-10 flex flex-col items-start justify-between gap-4 border-t border-divider pt-7 text-xs text-content-muted sm:flex-row sm:items-center"><p>Прототип использует демонстрационные данные и не изменяет медиатеку.</p><div className="flex gap-3"><span className="inline-flex items-center gap-1.5"><Youtube className="h-3.5 w-3.5" />YouTube</span><span className="inline-flex items-center gap-1.5"><HardDrive className="h-3.5 w-3.5" />Локальные файлы</span></div></footer>
      </main>

      {actionNotice && <div role="status" className="fixed bottom-4 left-1/2 z-50 flex w-[min(calc(100%-2rem),620px)] -translate-x-1/2 items-start gap-3 rounded-2xl border border-divider bg-panel p-4 text-sm shadow-2xl"><span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-primary text-white"><Check className="h-3.5 w-3.5" /></span><p className="min-w-0 flex-1 leading-6">{actionNotice}</p><button type="button" aria-label="Закрыть сообщение" onClick={() => setActionNotice("")} className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-content-muted hover:bg-layout">×</button></div>}
    </div>
  );
}
