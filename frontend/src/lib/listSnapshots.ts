export type VideoItem = { name: string; path: string; size: number; modifiedAt: number };
export type TorrentFile = { index: number; name: string; path: string; size: number; bytesCompleted: number; wanted: boolean; progress: number; streamable: boolean };
export type TorrentItem = {
  id: number; name: string; displayName: string; status: string; percentDone: number; progress: number;
  rateDownload: number; eta: number; sizeWhenDone: number; downloadedEver: number; addedDate: number;
  isFinished: boolean; files: TorrentFile[];
};

// The API has served both Go field names and lower camel case JSON.
export type VideoWire = Partial<VideoItem> & { Name?: string; Path?: string; Size?: number; ModifiedAt?: number };
type TorrentFileWire = Partial<TorrentFile> & { Index?: number; Name?: string; Path?: string; Size?: number; BytesCompleted?: number; Wanted?: boolean; Progress?: number; Streamable?: boolean };
type TorrentWire = Omit<Partial<TorrentItem>, "files"> & {
  ID?: number; Name?: string; DisplayName?: string; Status?: string; PercentDone?: number; Progress?: number;
  RateDownload?: number; ETA?: number; SizeWhenDone?: number; DownloadedEver?: number; AddedDate?: number;
  IsFinished?: boolean; files?: TorrentFileWire[]; Files?: TorrentFileWire[];
};
export type TorrentListWire = { enabled?: boolean; Enabled?: boolean; error?: string; Error?: string; items?: TorrentWire[]; Items?: TorrentWire[] };

// Normalizers return the old row when all its fields match. Allocate a list
// only at the first changed position, including within a torrent's files.
function snapshot<Wire, Row extends object>(
  values: Wire[], previous: Row[], normalize: (value: Wire, old?: Row) => Row,
): Row[] {
  if (!Array.isArray(values)) throw new Error("Сервер вернул некорректный список файлов.");
  let next: Row[] | undefined;
  for (let index = 0; index < values.length; index++) {
    const old = previous[index];
    const row = normalize(values[index], old);
    if (row !== old && !next) next = previous.slice(0, index);
    if (next) next.push(row);
  }
  return next ?? (values.length === previous.length ? previous : previous.slice(0, values.length));
}

export function videoSnapshot(values: VideoWire[], previous: VideoItem[]): VideoItem[] {
  return snapshot(values, previous, (value, old) => {
    const name = value.name ?? value.Name ?? "";
    const path = value.path ?? value.Path ?? "";
    const size = value.size ?? value.Size ?? 0;
    const modifiedAt = value.modifiedAt ?? value.ModifiedAt ?? 0;
    if (old && old.name === name && old.path === path && old.size === size && old.modifiedAt === modifiedAt) return old;
    return { name, path, size, modifiedAt };
  });
}

function normalizeFile(value: TorrentFileWire, old?: TorrentFile): TorrentFile {
  const index = value.index ?? value.Index ?? 0;
  const name = value.name ?? value.Name ?? "";
  const path = value.path ?? value.Path ?? "";
  const size = value.size ?? value.Size ?? 0;
  const bytesCompleted = value.bytesCompleted ?? value.BytesCompleted ?? 0;
  const wanted = value.wanted ?? value.Wanted ?? false;
  const progress = value.progress ?? value.Progress ?? 0;
  const streamable = value.streamable ?? value.Streamable ?? false;
  if (old && old.index === index && old.name === name && old.path === path && old.size === size
    && old.bytesCompleted === bytesCompleted && old.wanted === wanted
    && old.progress === progress && old.streamable === streamable) return old;
  return { index, name, path, size, bytesCompleted, wanted, progress, streamable };
}

export function torrentSnapshot(values: TorrentWire[], previous: TorrentItem[] = []): TorrentItem[] {
  return snapshot(values, previous, (value, old) => {
    const id = value.id ?? value.ID ?? 0;
    const name = value.name ?? value.Name ?? "";
    const displayName = value.displayName ?? value.DisplayName ?? "";
    const status = value.status ?? value.Status ?? "";
    const percentDone = value.percentDone ?? value.PercentDone ?? 0;
    const progress = value.progress ?? value.Progress ?? 0;
    const rateDownload = value.rateDownload ?? value.RateDownload ?? 0;
    const eta = value.eta ?? value.ETA ?? 0;
    const sizeWhenDone = value.sizeWhenDone ?? value.SizeWhenDone ?? 0;
    const downloadedEver = value.downloadedEver ?? value.DownloadedEver ?? 0;
    const addedDate = value.addedDate ?? value.AddedDate ?? 0;
    const isFinished = value.isFinished ?? value.IsFinished ?? false;
    const files = snapshot(value.files ?? value.Files ?? [], old?.files ?? [], normalizeFile);
    if (old && old.id === id && old.name === name && old.displayName === displayName && old.status === status
      && old.percentDone === percentDone && old.progress === progress && old.rateDownload === rateDownload
      && old.eta === eta && old.sizeWhenDone === sizeWhenDone && old.downloadedEver === downloadedEver
      && old.addedDate === addedDate && old.isFinished === isFinished && old.files === files) return old;
    return { id, name, displayName, status, percentDone, progress, rateDownload, eta, sizeWhenDone, downloadedEver, addedDate, isFinished, files };
  });
}

export function torrentStatusLabel(status: string) {
  switch (status.toLowerCase()) {
    case "stopped":
    case "paused": return "Остановлено";
    case "check_wait": return "В очереди на проверку";
    case "checking": return "Проверка";
    case "download_wait": return "В очереди на загрузку";
    case "downloading": return "Загрузка";
    case "seed_wait": return "В очереди на раздачу";
    case "seeding": return "Раздача";
    default: return "Неизвестно";
  }
}
