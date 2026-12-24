export type YouTubeRequest = { url: string; port: number; quality: number; audio: string; subtitle: string };
type Track = { id: string; language: string; label: string; bitrate: number; bytes: number };
export type YouTubeOptions = {
  title: string; duration: number; port: number;
  qualities: { height: number; fps: number; bytes: number; combined: boolean }[];
  audio: Track[]; subtitles: string[];
};

// Do not send a request per keystroke or send unrelated pasted URLs.
export function videoID(input: string) {
  try {
    const url = new URL(input.trim());
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port) return "";
    const path = url.pathname.replace(/^\/+|\/+$/g, "");
    let id = "";
    if (/^(www\.)?youtu\.be$/.test(url.hostname)) id = path;
    else if (/^((www|m|music)\.)?youtube\.com$/.test(url.hostname) || url.hostname === "www.youtube-nocookie.com") {
      id = path === "watch" ? url.searchParams.get("v") || "" : path.match(/^(?:shorts|embed|v|live)\/([^/]+)$/)?.[1] || "";
    }
    return /^[\w-]{11}$/.test(id) ? id : "";
  } catch { return ""; }
}

const names = typeof Intl.DisplayNames === "function" ? new Intl.DisplayNames("ru", { type: "language" }) : undefined;
export function languageName(code: string) {
  if (!code || code === "und") return "Основная";
  try {
    const label = names?.of(code) || code;
    return label.charAt(0).toUpperCase() + label.slice(1);
  } catch { return code; }
}

export function audioLabel(track: Track) {
  const lang = languageName(track.language);
  const label = track.label.replace(/\bDRC\b/g, "ровная громкость").trim();
  return [lang, label, track.bitrate ? track.bitrate + " кбит/с" : ""].filter(Boolean).join(" · ");
}

export async function importError(response: Response) {
  if (response.status === 401) return "Войдите в аккаунт заново.";
  if (response.status === 429) return "Слишком много запросов. Повторите попытку позже.";
  const result = await response.json().catch(() => null);
  if (typeof result?.error === "string" && result.error.length < 300) return result.error;
  return "Загрузчик YouTube не ответил. Повторите попытку позже.";
}
