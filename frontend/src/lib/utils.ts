import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function getResumeTime(entry?: { currentTime: number; duration: number; completed?: boolean }): number {
  if (!entry || entry.completed || !Number.isFinite(entry.currentTime) || !Number.isFinite(entry.duration) || entry.currentTime <= 0 || entry.duration <= 0) return 0;
  return entry.duration - entry.currentTime > Math.max(10, entry.duration * 0.02) ? entry.currentTime : 0;
}

export function getVideoTitle(path: string): string {
  const filename = path.split("/").pop()?.replace(/\.[^/.]+$/, "") || path;
  const title = filename.split(/[.\s_-]+(?:BDRip|BluRay|WEB-DL(?:Rip)?|WEBRip|DVDRip|HDTV|UHD|\d{3,4}p|x26[45])(?=[.\s_-]|$)/i)[0];
  return title.replace(/\s*\[[\w-]{11}\]$/, "").replace(/[._]+/g, " ").replace(/\s+/g, " ").trim() || filename;
}
