import { memo, useMemo, useState } from "react";
import { ArrowUpRight, DownloadCloud, ListVideo, Loader2, Play, SkipForward } from "lucide-react";
import { Link } from "react-router-dom";
import type { TorrentItem, TorrentFile, useAppContext, useTorrents } from "../contexts/AppContext";
import { episodeOption, groupEpisodes } from "../lib/episodes";
import { episodeAction, wantedWithEpisode, type importedEpisodes } from "../lib/playerEpisodes";
import { fileProgress } from "../lib/torrentQueue";
import { Select } from "./ui/select";
import { Button } from "./ui/button";

type EpisodeNavigationProps = {
  torrent: TorrentItem;
  current: TorrentFile;
} & Pick<ReturnType<typeof useAppContext>, "playVideo">
  & Pick<ReturnType<typeof useTorrents>, "selectTorrentFiles" | "toggleTorrentTransfer">;

function optionLabel(file: TorrentFile, current: TorrentFile) {
  const progress = fileProgress(file);
  const state = file.index === current.index ? "Сейчас в плеере"
    : progress === 100 ? file.streamable ? "Скачано" : "Файл недоступен"
    : file.wanted || progress > 0 ? `${progress}%` : "Не скачано";
  return episodeOption(file.path || file.name, state);
}

export const EpisodeNavigation = memo(function EpisodeNavigation({ torrent, current, playVideo, selectTorrentFiles, toggleTorrentTransfer }: EpisodeNavigationProps) {
  const [picked, setPicked] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const groups = useMemo(() => groupEpisodes(torrent.files), [torrent.files]);
  const ordered = useMemo(() => groups.flatMap(group => group.files), [groups]);
  const position = ordered.findIndex(file => file.index === current.index);
  if (position < 0 || ordered.length < 2) return null;

  const next = ordered[position + 1];
  const target = picked === null ? next : ordered.find(file => file.index === picked);
  const action = target && episodeAction(target, torrent.status);
  const label = action === "play" ? target === next ? "Следующая серия" : "Смотреть серию"
    : action === "add" ? "Добавить к загрузке"
    : action === "resume" ? "Продолжить загрузку"
    : action === "pending" ? "В загрузке"
    : action === "unavailable" ? "Файл недоступен" : "Смотреть серию";
  const Icon = !target ? Play : action === "play" ? target === next ? SkipForward : Play : DownloadCloud;

  const apply = async () => {
    if (!target || busy) return;
    setBusy(true);
    try {
      if (action === "play") {
        await playVideo({ name: target.name, path: target.path || target.name, size: target.size, modifiedAt: Date.now() },
          { torrentId: torrent.id, file: target });
      } else if (action === "add") {
        await selectTorrentFiles(torrent.id, wantedWithEpisode(torrent.files, target.index));
      } else if (action === "resume") {
        await toggleTorrentTransfer(torrent);
      }
    } finally { setBusy(false); }
  };

  return <nav aria-label="Серии торрента" className="surface min-w-0 space-y-3 p-4">
    <div className="flex items-center justify-between gap-2 text-sm">
      <span className="inline-flex min-w-0 items-center gap-2 font-semibold tabular-nums">
        <ListVideo aria-hidden className="size-5 shrink-0 text-brand" />
        <span className="shrink-0">Серия {position + 1} из {ordered.length}</span>
        <span className="hidden truncate font-normal text-content-muted sm:block">{torrent.displayName || torrent.name}</span>
      </span>
      <Link to={`/torrents?id=${torrent.id}`} className="-my-2 inline-flex min-h-11 shrink-0 items-center gap-1 font-medium text-brand hover:underline">
        К торренту<ArrowUpRight aria-hidden className="size-4" />
      </Link>
    </div>
    <div className="flex min-w-0 flex-col gap-2 sm:flex-row">
      <Select aria-label="Выбрать серию" disabled={busy} value={target?.index ?? ""}
        onChange={event => setPicked(Number(event.currentTarget.value))}
        className="tabular-nums sm:flex-1">
        {!target && <option value="" disabled>Выберите серию</option>}
        {groups.map(group => <optgroup key={group.key} label={group.label}>
          {group.files.map(file => <option key={file.index} value={file.index} disabled={file.index === current.index}>{optionLabel(file, current)}</option>)}
        </optgroup>)}
      </Select>
      <Button className="shrink-0 sm:min-w-48" disabled={busy || !target || action === "pending" || action === "unavailable"}
        onClick={() => void apply()}>
        {busy ? <Loader2 aria-hidden className="size-4 animate-spin" /> : <Icon aria-hidden className="size-4" />}{label}
      </Button>
    </div>
  </nav>;
});

type ImportedEpisodeProps = {
  series: NonNullable<ReturnType<typeof importedEpisodes>>;
  playVideo: EpisodeNavigationProps["playVideo"];
  path: string;
};

// Imported files are library videos. This control has no Transmission actions.
export const ImportedEpisodeNavigation = memo(function ImportedEpisodeNavigation({ series, path, playVideo }: ImportedEpisodeProps) {
  const [picked, setPicked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const target = picked === null ? series.next : series.groups.flatMap(group => group.files).find(video => video.path === picked);
  const isNext = !!target && target === series.next;

  const play = async () => {
    if (!target || busy) return;
    setBusy(true);
    try { await playVideo(target); }
    finally { setBusy(false); }
  };

  return <nav aria-label="Серии из библиотеки" className="surface min-w-0 space-y-3 p-4">
    <div className="flex items-center gap-2 text-sm font-semibold tabular-nums">
      <ListVideo aria-hidden className="size-5 shrink-0 text-brand" />
      Серия {series.position + 1} из {series.total}
    </div>
    <div className="flex min-w-0 flex-col gap-2 sm:flex-row">
      <Select aria-label="Выбрать серию" disabled={busy} value={target?.path ?? ""}
        onChange={event => setPicked(event.currentTarget.value)}
        className="tabular-nums sm:flex-1">
        {!target && <option value="" disabled>Выберите серию</option>}
        {series.groups.map(group => <optgroup key={group.key} label={group.label}>
          {group.files.map(video => <option key={video.path} value={video.path} disabled={video.path === path}>
            {episodeOption(video.path, video.path === path ? "Сейчас в плеере" : "В библиотеке")}
          </option>)}
        </optgroup>)}
      </Select>
      <Button className="shrink-0 sm:min-w-48" disabled={busy || !target} onClick={() => void play()}>
        {busy ? <Loader2 aria-hidden className="size-4 animate-spin" /> : isNext ? <SkipForward aria-hidden className="size-4" /> : <Play aria-hidden className="size-4" />}
        {isNext ? "Следующая серия" : "Смотреть серию"}
      </Button>
    </div>
  </nav>;
});
