import React, { memo, useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Download, FileVideo, Loader2, Pause, Play, Search, Trash2 } from "lucide-react";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import type { HistoryEntry } from "../contexts/AppContext";
import { Select } from "./ui/select";
import { Progress } from "./ui/progress";
import { formatBytes } from "../lib/formatBytes";
import { cn, getResumeTime } from "../lib/utils";
import { groupEpisodes } from "../lib/episodes";
import type { TorrentFile, TorrentItem } from "../lib/listSnapshots";
import { downloadSelection, editFiles, fileProgress, filterFiles, snapshotSummary, type TorrentEdits } from "../lib/torrentQueue";

const formatEta = (seconds: number) => {
  const mins = Math.floor(seconds / 60);
  const hours = Math.floor(mins / 60);
  return hours > 0 ? `${hours} ч ${mins % 60} мин` : mins > 0 ? `${mins} мин` : `${Math.ceil(seconds)} с`;
};
const filename = (file: TorrentFile) => (file.path || file.name).split(/[\\/]/).pop() || file.name;
const FILE_PAGE_SIZE = 30;

export type TorrentAction = { type: "toggle" } | { type: "remove" } | { type: "select" | "play"; file: TorrentFile }
  | { type: "apply"; edits: TorrentEdits };
interface RowProps {
  torrent: TorrentItem;
  search: string;
  busy: boolean;
  playing: boolean;
  history: ReadonlyMap<string, HistoryEntry>;
  edits?: TorrentEdits;
  onEdit: (torrent: TorrentItem, edits?: TorrentEdits) => void;
  onAction: (torrent: TorrentItem, action: TorrentAction) => void;
}

function TorrentFiles({ torrent, search, busy, playing, history, edits, onEdit, onAction, running, completed }: RowProps & { running: boolean; completed: number }) {
  const [query, setQuery] = useState(search);
  const [limit, setLimit] = useState(FILE_PAGE_SIZE);
  const [readyOnly, setReadyOnly] = useState(false);
  const [groupKey, setGroupKey] = useState("");
  const multiple = torrent.files.length > 1;
  const groups = useMemo(() => groupEpisodes(torrent.files), [torrent.files]);
  const group = groups.find(item => item.key === groupKey);
  const ordered = useMemo(() => group?.files ?? groups.flatMap(item => item.files), [group, groups]);
  const files = useMemo(() => filterFiles(ordered, query, readyOnly), [ordered, query, readyOnly]);
  const selection = useMemo(() => downloadSelection(torrent.files, edits), [torrent.files, edits]);
  const checked = (file: TorrentFile) => edits?.get(file.index) ?? file.wanted;
  const allChecked = !!files.length && files.every(checked);
  const scope = query.trim() || readyOnly ? "найденные" : !group ? "все" : group.label.includes("Сезон") ? "сезон" : "папку";

  return (
    <div className="space-y-3 border-t border-divider bg-layout/40 px-4 py-4 sm:px-6">
      {multiple && (
        <div className="flex flex-wrap items-center gap-2">
          {groups.length > 1 ? (
            <Select aria-label="Сезон или папка" className="@min-[680px]:max-w-64"
              value={groupKey} onChange={event => { setGroupKey(event.target.value); setLimit(FILE_PAGE_SIZE); }}>
              <option value="">Все файлы ({torrent.files.length})</option>
              {groups.map(item => <option key={item.key} value={item.key}>{item.label} ({item.files.length})</option>)}
            </Select>
          ) : groups[0]?.label !== "Видео" && <h3 className="mr-2 text-sm font-semibold [overflow-wrap:anywhere]">{groups[0]?.label}</h3>}
          <div className="relative w-full @min-[680px]:max-w-60">
            <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-3.5 size-4 text-content-muted" />
            <Input type="search" aria-label="Поиск по файлам раздачи" placeholder="Найти файл" className="pl-10"
              value={query} onChange={event => { setQuery(event.target.value); setLimit(FILE_PAGE_SIZE); }} />
          </div>
          {(completed > 0 || readyOnly) && <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm">
            <input type="checkbox" className="size-4" checked={readyOnly}
              onChange={event => { setReadyOnly(event.target.checked); setLimit(FILE_PAGE_SIZE); }} />
            Только скачанные
          </label>}
        </div>
      )}
      {multiple && <div className={`flex flex-wrap items-center gap-2 ${edits ? "sticky top-16 z-10 -mx-4 border-y border-divider bg-panel px-4 py-2 sm:-mx-6 sm:px-6 lg:top-0" : ""}`}>
        <Button className="px-2 @min-[400px]:px-3" variant="outline" disabled={busy || !files.length}
          onClick={() => onEdit(torrent, editFiles(edits, files, !allChecked))}>
          {allChecked ? "Снять выбор" : `Выбрать ${scope}`} ({files.length})
        </Button>
        <span role="status" className="min-w-24 flex-1 text-xs leading-5 tabular-nums text-content-muted">
          {edits && !selection.indexes.length ? "Оставьте хотя бы один файл или поставьте загрузку на паузу."
            : <>
              <span className="mr-2 inline-block">Выбрано {selection.indexes.length} из {torrent.files.length}</span>
              {selection.remaining > 0 && <span className="inline-block"><span aria-hidden className="mr-2 hidden @min-[880px]:inline">·</span>Осталось {formatBytes(selection.remaining)}</span>}
            </>}
        </span>
        {edits && <div className="flex w-full items-center gap-2 @min-[688px]:w-auto">
          <Button className="px-2" variant="ghost" disabled={busy} onClick={() => onEdit(torrent)}>Отмена</Button>
          <Button className="grow px-2 @min-[400px]:px-4" disabled={busy || !selection.indexes.length || (!selection.added && !selection.removed)}
            onClick={() => onAction(torrent, { type: "apply", edits })}>
            <Download className="hidden size-4 @min-[330px]:block" aria-hidden="true" />{selection.removed || !selection.remaining ? "Применить выбор" : "Скачать выбранные"}
          </Button>
        </div>}
      </div>}
      {!files.length && <p role="status" className="py-2 text-sm text-content-muted">По этим условиям файлов нет.</p>}
      <ul className="divide-y divide-divider" aria-label={`Файлы торрента «${torrent.displayName || torrent.name}»`}>
        {files.slice(0, limit).map(file => {
          const progress = fileProgress(file);
          const done = progress === 100;
          const path = file.path || file.name;
          const parent = path.slice(0, path.lastIndexOf("/") + 1);
          const playingLabel = done ? "Смотреть" : "Смотреть сейчас";
          const entry = history.get(path);
          const isChecked = checked(file);
          return (
            <li key={file.index} className="flex min-w-0 scroll-mt-36 items-center justify-between gap-2 py-3">
              <label className={`flex min-h-11 min-w-0 items-start gap-3 ${multiple ? "cursor-pointer" : ""}`}>
                {multiple ? <input type="checkbox" className="mt-0.5 size-4 shrink-0" aria-label={`Выбрать ${path}`}
                  checked={isChecked} disabled={busy} onChange={event => onEdit(torrent, editFiles(edits, [file], event.target.checked))} />
                  : <FileVideo aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-content-muted" />}
                <div className="min-w-0">
                  <p title={path} className="text-sm font-medium leading-5 [overflow-wrap:anywhere]">{filename(file)}</p>
                  {parent && <p className="mt-1 truncate text-xs text-content-muted" title={parent}>{parent}</p>}
                  <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums text-content-muted">
                    <span>{formatBytes(file.size)}</span>
                    {done ? <span className={file.streamable ? "text-success" : "text-destructive"}>{file.streamable ? "Скачано" : "Файл недоступен"}</span>
                      : <span>{progress}%</span>}
                    {isChecked !== file.wanted ? <span className="font-medium text-brand">{isChecked ? "К загрузке" : "Снять с загрузки"}</span>
                      : file.wanted && !done && <span className={running ? "font-medium text-brand" : "font-medium text-warning"}>{running ? "В очереди" : "На паузе"}</span>}
                    {entry?.completed ? <span className="text-success">Просмотрено</span> : getResumeTime(entry) > 0 && <span>Начато</span>}
                  </div>
                </div>
              </label>
              {!edits && <div className="flex shrink-0 flex-col gap-2 empty:hidden @min-[450px]:flex-row">
                {!done && (!file.wanted || !running) && (
                  <Button variant="outline" className="min-w-11 px-2 @min-[680px]:px-3" disabled={busy} title={file.wanted ? "Продолжить" : "Скачать"}
                    onClick={() => onAction(torrent, file.wanted ? { type: "toggle" } : { type: "select", file })}>
                    <Download aria-hidden="true" className="size-4" />
                    <span className="sr-only @min-[680px]:not-sr-only">{file.wanted ? "Продолжить" : "Скачать"}</span>
                  </Button>
                )}
                {file.streamable && (
                  <Button variant="outline" className="min-w-11 px-2 text-brand @min-[680px]:px-3" title={playingLabel} disabled={busy || playing}
                    onClick={() => onAction(torrent, { type: "play", file })}>
                    <Play aria-hidden="true" className="size-4" />
                    <span className="sr-only @min-[680px]:not-sr-only">{playingLabel}</span>
                  </Button>
                )}
              </div>}
            </li>
          );
        })}
      </ul>
      {files.length > limit && (
        <Button className="w-full" variant="outline" onClick={() => setLimit(old => old + FILE_PAGE_SIZE)}>
          Ещё {Math.min(FILE_PAGE_SIZE, files.length - limit)} из {files.length - limit}
        </Button>
      )}
      <p className="text-xs leading-5 text-content-muted">
        {torrent.addedDate > 0 && `Добавлен ${new Date(torrent.addedDate * 1000).toLocaleDateString("ru-RU")}. `}
        {torrent.downloadedEver > 0 && `Всего загружено ${formatBytes(torrent.downloadedEver)}.`}
      </p>
    </div>
  );
}

export const TorrentQueueItem = memo(function TorrentQueueItem(props: RowProps & { reveal: boolean }) {
  const { torrent, search, busy, playing, onAction, reveal, edits } = props;
  const [expanded, setExpanded] = useState(reveal || !!edits);
  const rowRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!reveal) return;
    setExpanded(true);
    rowRef.current?.scrollIntoView({ block: "start" });
    rowRef.current?.focus({ preventScroll: true });
  }, [reveal]);
  const [confirming, setConfirming] = useState(false);
  const deleteRef = useRef<HTMLButtonElement>(null);
  const title = torrent.displayName || torrent.name;
  const { current, running, active, paused, progress, label, completed, waiting, selectedCount, selectedCompleted, size, bytesCompleted } =
    snapshotSummary(torrent);
  const done = progress === 100;
  const wholeTorrent = !selectedCount && torrent.files.length > 1;
  const currentName = current && filename(current);
  const showFile = currentName && currentName !== title && currentName.replace(/\.[^.]+$/, "") !== title;
  const filesId = `torrent-files-${torrent.id}`;
  const stopLabel = done ? "Остановить раздачу" : "Приостановить загрузку";
  const cancelRemoval = () => {
    setConfirming(false);
    deleteRef.current?.focus();
  };
  return (
    <article ref={rowRef} tabIndex={-1} aria-label={title} aria-busy={busy} className="min-w-0 scroll-mt-24">
      <div className={cn("grid min-w-0 grid-cols-12 items-center gap-3 p-4 sm:px-6 sm:py-5 @min-[880px]:gap-4",
        expanded && "bg-nav-active/40")}>
        <div className="col-span-12 min-w-0 @min-[580px]:col-span-6 @min-[880px]:col-span-4">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-medium">
            <span className={`inline-flex items-center gap-1.5 ${active ? "text-brand" : done && !waiting ? "text-success" : paused ? "text-warning" : "text-content-muted"}`}>
              {done && !waiting && !active ? <Check aria-hidden="true" className="size-4" /> : <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />}
              {label}
            </span>
            {selectedCount > 1 && <span className="text-content-muted">Скачано {selectedCompleted} из {selectedCount}</span>}
            {wholeTorrent && <span className="text-content-muted">Скачано {completed} из {torrent.files.length}</span>}
            {!!edits && !expanded && <span className="text-brand">Выбор не применён</span>}
            {busy && <Loader2 aria-hidden="true" className="size-4 animate-spin text-brand" />}
          </div>
          <h2 title={title} className="mt-1 line-clamp-2 text-base font-semibold leading-6 tracking-tight [overflow-wrap:anywhere]">{title}</h2>
          {current && showFile && <p className="mt-1 truncate text-xs text-content-muted" title={current.path || current.name}>{currentName}</p>}
        </div>

        <div className="col-span-12 min-w-0 text-xs tabular-nums text-content-muted @min-[580px]:col-span-6 @min-[880px]:col-span-3">
          {current || wholeTorrent ? (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>{!done && `${formatBytes(bytesCompleted)} из `}{formatBytes(size)}</span>
                <span className={`font-semibold ${done ? "text-success" : "text-content"}`}>{progress}%</span>
              </div>
              <Progress value={progress} tone={done ? "success" : paused ? "muted" : "primary"}
                label={`Загрузка «${selectedCount === 1 && current ? filename(current) : title}»`} />
              {done && !current?.streamable && <p className="text-destructive">Файл недоступен</p>}
              {active && !done && <div className="flex flex-wrap justify-between gap-2">
                <span>{formatBytes(torrent.rateDownload)}/с</span>
                {torrent.eta > 0 && <span>Осталось {formatEta(torrent.eta)}</span>}
              </div>}
            </div>
          ) : <p>{torrent.files.length ? "Загрузка начнётся после выбора." : "Нет поддерживаемых видеофайлов."}</p>}
        </div>

        <div className="col-span-12 flex min-w-0 flex-wrap items-center gap-1 @min-[880px]:col-span-5 @min-[880px]:justify-end">
          {!!torrent.files.length && (
            <Button className="mr-auto gap-1 px-2 @min-[880px]:mr-0" variant={waiting ? "default" : "ghost"} aria-label={`Файлы торрента «${title}»`}
              aria-expanded={expanded} aria-controls={filesId} onClick={() => setExpanded(value => !value)}>
              <ChevronDown aria-hidden="true" className={cn("size-4 transition-transform", expanded && "rotate-180")} />
              {waiting && !expanded ? "Выбрать" : "Файлы"}
              <span className="hidden tabular-nums @min-[322px]:inline">({torrent.files.length})</span>
            </Button>
          )}
          {current?.streamable && (
            <Button variant="outline" className="min-w-11 px-2 text-brand" aria-label="Смотреть" title={`Смотреть · ${currentName}`} disabled={busy || playing || confirming || !!edits}
              onClick={() => onAction(torrent, { type: "play", file: current })}>
              <Play aria-hidden="true" className="size-4 fill-current" /><span className="hidden @min-[390px]:inline">Смотреть</span>
            </Button>
          )}
          {(running || paused) && (
            <Button variant="outline" size="icon" aria-label={running ? stopLabel : "Продолжить загрузку"}
              title={running ? stopLabel : "Продолжить загрузку"} disabled={busy || confirming} onClick={() => onAction(torrent, { type: "toggle" })}>
              {running ? <Pause aria-hidden="true" className="size-4" /> : <Download aria-hidden="true" className="size-4" />}
            </Button>
          )}
          <Button ref={deleteRef} variant="ghost" size="icon" title="Удалить из очереди" className="text-content-muted hover:bg-destructive/5 hover:text-destructive"
            aria-label={`Удалить торрент «${title}»`} aria-expanded={confirming} disabled={busy} onClick={() => setConfirming(value => !value)}>
            <Trash2 aria-hidden="true" className="size-4" />
          </Button>
        </div>
      </div>
      {confirming && (
        <div role="group" aria-label="Подтверждение удаления" className="flex flex-wrap items-center justify-between gap-3 border-t border-destructive/20 bg-destructive/5 p-4 sm:px-6"
          onKeyDown={event => { if (!busy && event.key === "Escape") cancelRemoval(); }}>
          <div className="space-y-1">
            <p className="text-sm font-semibold">Удалить торрент из очереди?</p>
            <p className="text-sm text-content-muted">Загрузка и раздача остановятся. Скачанные файлы останутся в библиотеке.</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" autoFocus disabled={busy} onClick={cancelRemoval}>Оставить</Button>
            <Button variant="destructive" disabled={busy} onClick={() => onAction(torrent, { type: "remove" })}>Удалить торрент</Button>
          </div>
        </div>
      )}
      <div id={filesId} hidden={!expanded}>
        {expanded && !!torrent.files.length && <TorrentFiles key={search} {...props} busy={busy || confirming} running={running} completed={completed} />}
      </div>
    </article>
  );
});
