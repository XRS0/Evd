import type { HistoryEntry, VideoItem } from "../contexts/AppContext";
import { getResumeTime, getVideoTitle } from "./utils";

export type LibraryView = "all" | "continue" | "later" | "watched";
export const sortLabels = { recent: "Сначала новые", title: "По названию", size: "Сначала большие" };
export type LibraryOrder = keyof typeof sortLabels;
const titleOrder = new Intl.Collator("ru", { numeric: true, sensitivity: "base" });
const normalize = (value: string) => value.toLowerCase().replace(/ё/g, "е");

export function indexLibrary(videos: VideoItem[]) {
  return videos.map(video => {
    const title = getVideoTitle(video.path);
    return { video, title, text: normalize(video.path + " " + title) };
  });
}

export function libraryLists(index: ReturnType<typeof indexLibrary>, history: Map<string, HistoryEntry>, later: Set<string>) {
  const lists: Record<LibraryView, typeof index> = { all: index, continue: [], later: [], watched: [] };
  for (const row of index) {
    const path = row.video.path;
    const entry = history.get(path);
    if (entry?.completed) lists.watched.push(row);
    else if (getResumeTime(entry) > 0) lists.continue.push(row);
    if (later.has(path)) lists.later.push(row);
  }
  return lists;
}

// Filtering preserves the existing order, including ties in the natural title sort.
export function filterLibrary(rows: ReturnType<typeof indexLibrary>, query: string) {
  const words = normalize(query.trim()).split(/\s+/).filter(Boolean);
  return words.length ? rows.filter(row => words.every(word => row.text.includes(word))) : rows;
}

export function searchLibrary(rows: ReturnType<typeof indexLibrary>, query: string, order: LibraryOrder) {
  const matches = filterLibrary(rows, query);
  const sorted = matches === rows ? rows.slice() : matches;
  return sorted.sort((a, b) => {
    if (order === "title") return titleOrder.compare(a.title, b.title);
    if (order === "size") return b.video.size - a.video.size;
    return b.video.modifiedAt - a.video.modifiedAt;
  });
}
