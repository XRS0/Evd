import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Activity, ArrowRight, DownloadCloud, FileText, Loader2, Search } from "lucide-react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { TorrentQueueItem, type TorrentAction } from "../components/TorrentQueueItem";
import { Select } from "../components/ui/select";
import { Button, buttonVariants } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { useAppContext, useTorrents, useWatchHistory, type TorrentItem } from "../contexts/AppContext";
import {
  downloadSelection, fileSearch, filterTorrents, playbackAction, torrentFilters,
  validateTorrentImport, type TorrentEdits, type TorrentFilter,
} from "../lib/torrentQueue";

const torrentKey = (torrent: TorrentItem) => `${torrent.id}-${torrent.addedDate}-${torrent.name}`;
const plurals = new Intl.PluralRules("ru");
const fileCount = (count: number) => {
  const form = plurals.select(count);
  return `${count} ${form === "one" ? "файл" : form === "few" ? "файла" : "файлов"}`;
};

export function TorrentsPage() {
  const { addToast, playVideo } = useAppContext();
  const {
    transmissionStatus, transmissionError, torrents, isTorrentLoading, isTorrentUploading,
    torrentMessage, refreshTorrents, uploadTorrent, toggleTorrentTransfer, removeTorrent,
    selectTorrentFiles, enableTorrentStreaming,
  } = useTorrents();
  const { watchHistory } = useWatchHistory();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [focusId, setFocusId] = useState(params.get("id"));
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<TorrentFilter>("all");
  const [drafts, setDrafts] = useState<Record<string, TorrentEdits>>({});
  const history = useMemo(() => new Map(watchHistory.map(entry => [entry.path, entry])), [watchHistory]);
  const onEdit = useCallback((torrent: TorrentItem, edits?: TorrentEdits) => {
    setDrafts(previous => {
      const key = torrentKey(torrent);
      if (edits?.size) return { ...previous, [key]: edits };
      if (!previous[key]) return previous;
      const next = { ...previous };
      delete next[key];
      return next;
    });
  }, []);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [displayName, setDisplayName] = useState("");
  const [dragging, setDragging] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const importRef = useRef<HTMLInputElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const uploading = useRef(false);
  const pendingRef = useRef(new Map<number, TorrentAction>());
  const [pending, setPending] = useState(pendingRef.current);
  const playing = [...pending.values()].some(action => action.type === "play");
  const visible = useMemo(() => filterTorrents(torrents, filter, query), [torrents, filter, query]);
  const offline = transmissionStatus !== "online" && !isTorrentLoading;
  const canImport = !offline && !isTorrentUploading && !selectedFile;

  const resetFilters = () => {
    setQuery("");
    setFilter("all");
    setFocusId(null);
  };
  const selectImport = useCallback((files: FileList) => {
    if (!canImport || uploading.current) return;
    const message = validateTorrentImport(files);
    if (message) { addToast({ type: "error", message }); return; }
    setSelectedFile(files[0]);
    setDisplayName("");
  }, [canImport, addToast]);

  useEffect(() => {
    const over = (event: DragEvent) => {
      if (!event.dataTransfer?.types.includes("Files")) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = canImport ? "copy" : "none";
      setDragging(canImport);
    };
    const leave = (event: DragEvent) => { if (!event.relatedTarget) setDragging(false); };
    const drop = (event: DragEvent) => {
      if (!event.dataTransfer?.types.includes("Files")) return;
      event.preventDefault();
      setDragging(false);
      selectImport(event.dataTransfer.files);
    };
    window.addEventListener("dragover", over);
    window.addEventListener("dragleave", leave);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragover", over);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("drop", drop);
    };
  }, [canImport, selectImport]);

  const closeImport = () => {
    setSelectedFile(null);
    setDisplayName("");
    requestAnimationFrame(() => addButton.current?.focus());
  };
  const addTorrent = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!selectedFile || uploading.current || isTorrentUploading) return;
    uploading.current = true;
    try {
      if (await uploadTorrent(selectedFile, displayName)) {
        closeImport();
        resetFilters();
      }
    } finally { uploading.current = false; }
  };

  const onAction = useCallback(async (torrent: TorrentItem, action: TorrentAction) => {
    const { id } = torrent;
    if (pendingRef.current.has(id) || (action.type === "play" && [...pendingRef.current.values()].some(item => item.type === "play"))) return;
    pendingRef.current = new Map(pendingRef.current).set(id, action);
    setPending(pendingRef.current);
    try {
      if (action.type === "toggle") { await toggleTorrentTransfer(torrent); return; }
      if (action.type === "remove") { if (await removeTorrent(id)) onEdit(torrent); return; }
      if (action.type === "apply") {
        const { indexes, removed, added } = downloadSelection(torrent.files, action.edits);
        if (!indexes.length || (!added && !removed)) return;
        if (removed && !window.confirm(`Снять с загрузки ${fileCount(removed)}? Скачанные данные сохранятся. В очереди останется ${fileCount(indexes.length)}.`)) return;
        if (await selectTorrentFiles(id, indexes)) {
          onEdit(torrent);
          addToast({ type: "success", message: `Для загрузки выбрано ${fileCount(indexes.length)}.` });
        }
        return;
      }
      const { file } = action;
      const addFile = () => {
        const { indexes } = downloadSelection(torrent.files, new Map([[file.index, true]]));
        return selectTorrentFiles(id, indexes);
      };
      if (action.type === "select") {
        if (await addFile()) addToast({ type: "info", message: `Загружаем «${file.name}»` });
        return;
      }
      const prepare = playbackAction(torrent, file);
      if (prepare === "unavailable") return;
      if (prepare === "select" && !await addFile()) return;
      if (prepare === "resume" && !await toggleTorrentTransfer(torrent)) return;
      if (prepare === "stream") await enableTorrentStreaming(id);
      if (!pageRef.current) return;
      const video = { name: file.name, path: file.path || file.name, size: file.size, modifiedAt: Date.now() };
      await playVideo(video, { torrentId: id, file });
      if (pageRef.current) navigate("/player");
    } catch (error: unknown) {
      addToast({ type: "error", message: error instanceof Error ? error.message : "Не удалось выполнить действие с торрентом" });
    } finally {
      const next = new Map(pendingRef.current);
      next.delete(id);
      pendingRef.current = next;
      setPending(next);
    }
  }, [toggleTorrentTransfer, removeTorrent, onEdit, selectTorrentFiles, addToast, enableTorrentStreaming, playVideo, navigate]);

  return (
    <div ref={pageRef} className="@container space-y-6">
      <header className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
        <div className="space-y-2">
          <h1 className="page-title">Торренты</h1>
          {!offline && <p className="page-description">Перетащите сюда файл .torrent или выберите его на устройстве.</p>}
        </div>
        <input ref={importRef} type="file" id="torrent-upload" className="hidden" accept=".torrent" onChange={event => {
          if (event.currentTarget.files?.length) selectImport(event.currentTarget.files);
          event.currentTarget.value = "";
        }} />
        <Button ref={addButton} onClick={() => importRef.current?.click()} disabled={!canImport} className="shrink-0">
          <DownloadCloud aria-hidden="true" className="size-4" />Добавить .torrent
        </Button>
      </header>

      {dragging && canImport && <div role="status" className="pointer-events-none fixed inset-4 z-50 flex items-center justify-center rounded-3xl border-2 border-dashed border-primary bg-panel/95 p-6 text-center text-lg font-semibold text-brand">
        Отпустите файл .torrent, чтобы добавить его
      </div>}

      {offline ? (
        <section className="surface mx-auto flex max-w-xl flex-col items-center gap-4 p-6 text-center sm:mt-12 sm:p-10">
          <Activity aria-hidden="true" className="size-6 text-content-muted" />
          <h2 className="section-title">Нет связи с Transmission</h2>
          <p className="page-description max-w-md break-words">{transmissionError || "Пока сервис загрузок недоступен, можно смотреть видео из библиотеки."}</p>
          <div className="mt-2 flex flex-wrap justify-center gap-3">
            <Button variant="outline" disabled={refreshing} onClick={async () => {
              setRefreshing(true);
              try { await refreshTorrents(); } finally { setRefreshing(false); }
            }}>{refreshing && <Loader2 aria-hidden="true" className="size-4 animate-spin" />}Проверить подключение</Button>
            <Link to="/library" className={buttonVariants({ variant: "link" })}>В библиотеку<ArrowRight aria-hidden="true" className="size-4" /></Link>
          </div>
        </section>
      ) : <>
        {selectedFile && (
          <form onSubmit={addTorrent} className="surface space-y-4 p-4 sm:p-6"
            onKeyDown={event => { if (event.key === "Escape" && !uploading.current) closeImport(); }}>
            <div className="flex items-start gap-2">
              <FileText aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-brand" />
              <div>
                <h2 className="font-semibold [overflow-wrap:anywhere]">{selectedFile.name}</h2>
                <p className="page-description">После добавления выберите отдельные файлы, сезон или весь сериал.</p>
              </div>
            </div>
            <div className="flex flex-wrap items-end gap-3">
              <div className="min-w-0 flex-auto space-y-1">
                <label htmlFor="torrent-name" className="text-sm font-medium">Название в очереди <span className="text-content-muted">(необязательно)</span></label>
                <Input id="torrent-name" autoFocus autoComplete="off" maxLength={120} value={displayName} disabled={isTorrentUploading} onChange={event => setDisplayName(event.target.value)} />
              </div>
              <Button type="submit" disabled={isTorrentUploading}>{isTorrentUploading && <Loader2 aria-hidden="true" className="size-4 animate-spin" />}{isTorrentUploading ? torrentMessage : "Добавить торрент"}</Button>
              <Button type="button" variant="outline" disabled={isTorrentUploading} onClick={closeImport}>Отмена</Button>
            </div>
          </form>
        )}

        {!torrents.length ? (
          <section className="surface flex flex-col items-center gap-3 px-6 py-12 text-center" role="status">
            {isTorrentLoading ? <><Loader2 aria-hidden="true" className="size-5 animate-spin" />Загружаем очередь…</>
              : <><DownloadCloud aria-hidden="true" className="size-8 text-content-muted" />
                <h2 className="section-title">Торрентов пока нет</h2>
                <p className="page-description">Добавьте торрент и выберите, что скачать.</p></>}
          </section>
        ) : (
          <section aria-label="Очередь торрентов" className="surface divide-y divide-divider">
            <div className="grid grid-cols-12 items-center gap-3 p-4 sm:px-6">
              <div className="relative col-span-12 @min-[580px]:col-span-6 @min-[880px]:col-span-5">
                <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-3.5 size-4 text-content-muted" />
                <Input className="pl-10" type="search" aria-label="Поиск по торрентам и файлам" placeholder="Торрент или файл" value={query}
                  onChange={event => { setFocusId(null); setQuery(event.target.value); }} />
              </div>
              <Select aria-label="Фильтр торрентов" value={filter} onChange={event => { setFocusId(null); setFilter(event.target.value as TorrentFilter); }}
                className="col-span-9 @min-[580px]:col-span-4 @min-[880px]:col-span-3">
                {Object.entries(torrentFilters).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
              </Select>
              <span role="status" className="col-span-3 text-right text-xs tabular-nums text-content-muted @min-[580px]:col-span-2 @min-[880px]:col-span-4">
                {visible.length} из {torrents.length}
              </span>
            </div>
            {!visible.length && <div className="flex flex-col items-center gap-3 p-8 text-center">
              <h2 className="section-title">Ничего не найдено</h2>
              <Button variant="outline" onClick={resetFilters}>Сбросить фильтры</Button>
            </div>}
            {visible.map(torrent => <TorrentQueueItem key={torrentKey(torrent)} torrent={torrent}
              edits={drafts[torrentKey(torrent)]} history={history} onEdit={onEdit}
              reveal={focusId === String(torrent.id)} search={fileSearch(torrent, query)}
              busy={pending.has(torrent.id)} playing={playing} onAction={onAction} />)}
          </section>
        )}
      </>}
    </div>
  );
}
