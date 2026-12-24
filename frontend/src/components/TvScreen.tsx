import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { TvMinimalPlay } from "lucide-react";
import { useLocation } from "react-router-dom";
import { useAppContext } from "../contexts/AppContext";
import { tvTransition, type TvMode } from "../lib/tvMode";
import { Button } from "./ui/button";

type Screen = HTMLDivElement & { webkitRequestFullscreen?: () => void };
type FullscreenDocument = Document & { webkitFullscreenElement?: Element; webkitExitFullscreen?: () => void };
const owner = () => document.fullscreenElement || (document as FullscreenDocument).webkitFullscreenElement;

type TvControls = {
  receive: (id: string) => void;
  wait: (name: string) => void;
  playing: boolean;
  native: boolean;
  maximize: () => void;
  exit: () => void;
};
const TvContext = createContext<TvControls | null>(null);
export const useTvScreen = () => useContext(TvContext);

// A phone gesture cannot authorize fullscreen in another browser. Keep the
// viewport-sized player on denial and allow a local gesture to upgrade it.
function requestScreen(screen: Screen | null) {
  if (!screen || owner()) return;
  try {
    if (screen.requestFullscreen) void screen.requestFullscreen({ navigationUI: "hide" }).catch(() => {});
    else screen.webkitRequestFullscreen?.();
  } catch { /* Older WebKit can reject synchronously. */ }
}

function releaseScreen(screen: Screen | null) {
  if (!screen || owner() !== screen) return;
  if (document.exitFullscreen) void document.exitFullscreen().catch(() => {});
  else (document as FullscreenDocument).webkitExitFullscreen?.();
}

// Keep the same fullscreen element throughout navigation, source changes,
// retries and episode switches. Only a new cast opens it automatically.
export function TvScreen({ available, children }: { available: boolean; children: ReactNode }) {
  const { pathname } = useLocation();
  const { activeVideo } = useAppContext();
  const screen = useRef<Screen>(null);
  const [pending, receive] = useState("");
  const [mode, setMode] = useState<TvMode>("inline");
  const [name, setName] = useState("");
  const [native, setNative] = useState(false);
  const expanded = mode !== "inline";
  const maximize = useCallback(() => requestScreen(screen.current), []);
  const exit = useCallback(() => {
    receive("");
    setMode("inline");
    setNative(false);
    releaseScreen(screen.current);
  }, []);
  const wait = useCallback((device: string) => {
    setName(device);
    setMode("waiting");
    maximize();
  }, [maximize]);

  useLayoutEffect(() => {
    const transition = tvTransition(mode, available, pathname, pending, activeVideo?.remoteId);
    if (transition === "open") {
      receive("");
      setMode("playing");
      if (!expanded) maximize();
    } else if (transition === "exit" && (expanded || pending)) exit();
  }, [available, pathname, pending, activeVideo?.remoteId, mode, expanded, exit, maximize]);

  useLayoutEffect(() => {
    const node = screen.current!;
    const changed = () => {
      if (owner() === node) {
        if (expanded) setNative(true);
        else releaseScreen(node);
      } else if (native) exit();
    };
    document.addEventListener("fullscreenchange", changed);
    document.addEventListener("webkitfullscreenchange", changed);
    return () => {
      document.removeEventListener("fullscreenchange", changed);
      document.removeEventListener("webkitfullscreenchange", changed);
    };
  }, [native, expanded, exit]);

  useLayoutEffect(() => {
    if (!expanded) return;
    const node = screen.current!;
    const background: HTMLElement[] = [];
    // Prevent keyboard navigation and scrolling into the obscured layout.
    for (let current: HTMLElement = node; current.parentElement && current.parentElement !== document.body; current = current.parentElement) {
      for (const sibling of Array.from(current.parentElement.children)) {
        if (sibling !== current && sibling instanceof HTMLElement && !sibling.inert) {
          sibling.inert = true;
          background.push(sibling);
        }
      }
    }
    const escape = (event: KeyboardEvent) => {
      if (!event.defaultPrevented && event.key === "Escape") exit();
    };
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("keydown", escape);
      background.forEach(element => { element.inert = false; });
      releaseScreen(node);
    };
  }, [expanded, exit]);

  const controls = useMemo(() => available ? { receive, wait, playing: mode === "playing", native, maximize, exit } : null,
    [available, wait, mode, native, maximize, exit]);
  return <TvContext.Provider value={controls}>
    <div ref={screen} data-tv-screen={expanded ? mode : undefined}
      className={expanded ? "fixed inset-0 z-[110] overflow-hidden overscroll-none bg-black text-white" : undefined}>
      <div hidden={mode === "waiting"} className={mode === "playing" ? "h-full" : undefined}>{children}</div>
      {mode === "waiting" && <section aria-labelledby="tv-name" className="grid h-full grid-cols-12 items-center overflow-auto overscroll-contain bg-[#080b12] p-6 text-center">
        <div className="col-span-full mx-auto flex max-w-xl flex-col items-center gap-6">
          <TvMinimalPlay className="size-16 text-blue-400" aria-hidden />
          <h1 id="tv-name" className="max-w-full text-3xl font-semibold tracking-tight [overflow-wrap:anywhere] sm:text-5xl">{name}</h1>
          <p className="text-lg text-slate-300 sm:text-2xl">Откройте фильм на телефоне, нажмите «На другом устройстве» и выберите этот экран.</p>
          <Button autoFocus variant="outline" onClick={exit}>Выйти из режима ТВ</Button>
        </div>
      </section>}
    </div>
  </TvContext.Provider>;
}
