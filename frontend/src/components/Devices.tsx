import { createContext, useContext, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { ArrowLeft, Cast, MonitorPlay, TvMinimalPlay, X } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { useAppContext } from "../contexts/AppContext";
import { useAuth } from "../contexts/AuthContext";
import { getVideoTitle } from "../lib/utils";
import { videoSnapshot } from "../lib/listSnapshots";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { controlPlayer, observePlayback, randomKey, type Device } from "../lib/devicePlayback";
import { useTvScreen } from "./TvScreen";
import { DeviceRemote } from "./DeviceRemote";

type CastRequest = { path?: string; position?: number; videoRef?: RefObject<HTMLVideoElement | null> };
const OpenDeviceDialog = createContext<(request: CastRequest) => void>(() => {});

export function DeviceProvider({ children }: { children: ReactNode }) {
  const [request, setRequest] = useState<CastRequest | null>(null);
  return <OpenDeviceDialog.Provider value={setRequest}>
    {children}
    {request && <DevicePicker {...request} close={() => setRequest(null)} />}
  </OpenDeviceDialog.Provider>;
}

export function useDeviceDialog() { return useContext(OpenDeviceDialog); }

const nameKey = (account: string) => "evd:device-name:" + account;
const connectionKey = (account: string) => "evd:online-device:" + account;
const changed = "evd-device-name";
let localConnection = "";

// The elected tab reuses the same screen across routine SSE renewals. Without
// Web Locks keep separate identities so two tabs cannot evict each other.
function deviceKey(account: string) {
  const fresh = randomKey();
  if (!navigator.locks) return fresh;
  try {
    const key = "evd:device-key:" + account;
    const saved = localStorage.getItem(key);
    if (saved && /^[a-f0-9]{32}$/.test(saved)) return saved;
    localStorage.setItem(key, fresh);
  } catch { /* The in-memory key still survives reconnects. */ }
  return fresh;
}

function deviceName(account: string) {
  try {
    const saved = localStorage.getItem(nameKey(account));
    if (saved) return saved;
  } catch { /* Without storage a session can still receive commands. */ }
  const ua = navigator.userAgent;
  if (/smart[- ]?tv|tizen|webos|android tv/i.test(ua)) return "Телевизор";
  if (/iphone|ipad/i.test(ua)) return /iphone/i.test(ua) ? "iPhone" : "iPad";
  if (/android/i.test(ua)) return "Android";
  if (/macintosh/i.test(ua)) return "Mac";
  if (/windows/i.test(ua)) return "Компьютер Windows";
  return "Компьютер";
}

export function DeviceSettings() {
  const tv = useTvScreen();
  const account = useAuth().user!.id;
  const [name, setName] = useState(() => deviceName(account));
  const [note, setNote] = useState("");
  const valid = name.trim().length > 0 && !/[\p{Cc}\p{Cf}]/u.test(name);
  return (
    <section aria-labelledby="device-title" className="surface col-span-full min-w-0 space-y-4 p-4 sm:p-6">
      <header className="space-y-2">
        <h2 id="device-title" className="section-title">Воспроизведение на другом устройстве</h2>
        <p className="page-description">Откройте EVD на обоих устройствах под одним аккаунтом. В библиотеке или плеере нажмите «На другом устройстве» и выберите экран. После отправки откроется пульт. Чтобы вернуться к нему, нажмите «Пульт» в меню или на верхней панели телефона. Экраны в комнате совместного просмотра недоступны.</p>
      </header>
      <form className="flex flex-col gap-2 sm:flex-row sm:items-end" onSubmit={event => {
        event.preventDefault();
        if (!valid) return;
        try {
          localStorage.setItem(nameKey(account), name.trim());
          window.dispatchEvent(new Event(changed));
          setNote("Имя сохранено в этом браузере.");
        } catch { setNote("Не удалось сохранить имя. Проверьте настройки браузера."); }
      }}>
        <div className="min-w-0 flex-1 space-y-2">
          <label htmlFor="device-name" className="block text-sm font-medium">Имя этого устройства</label>
          <Input id="device-name" value={name} onChange={event => { setName(event.target.value); setNote(""); }} maxLength={48} required placeholder="Например, телевизор в гостиной" />
        </div>
        <Button type="submit" variant="outline" disabled={!valid}>Сохранить имя</Button>
      </form>
      {note && <p role="status" className="page-description">{note}</p>}
      {tv && <div className="flex flex-col gap-3 border-t border-divider pt-4 sm:flex-row sm:items-center sm:gap-4">
        <Button className="shrink-0" type="button" onClick={() => tv.wait(deviceName(account))}><TvMinimalPlay className="size-5" />Режим ТВ</Button>
        <p className="page-description">Включите на телевизоре перед просмотром, чтобы скрыть панели браузера. Фильм с телефона откроется на весь экран.</p>
      </div>}
    </section>
  );
}

// One receiver per browser profile, even with multiple EVD tabs. A room
// temporarily withdraws its receiver so a remote request can't interrupt it.
export function DeviceReceiver() {
  const receiveCast = useTvScreen()?.receive;
  const { user } = useAuth();
  const { playVideo, addToast } = useAppContext();
  const navigate = useNavigate();
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  useEffect(() => {
    if (!user?.id) return;
    const account = user.id;
    const key = connectionKey(account);
    const lifecycle = new AbortController();
    let stream: EventSource | undefined;
    let pending: AbortController | undefined;
    let lastCommand = "";
    let leader = false;
    let clientKey = "";
    let stopReports: (() => void) | undefined;
    const identify = (id: string) => {
      stopReports?.();
      stopReports = undefined;
      localConnection = id;
      try { if (id) localStorage.setItem(key, id); else localStorage.removeItem(key); } catch { /* Single-tab fallback. */ }
    };
    const close = () => {
      stream?.close();
      stream = undefined;
      if (leader) identify("");
    };
    const receive = async (id: string, path: string, position: number) => {
      if (!id || id === lastCommand || !path || !Number.isFinite(position) || position < 0) return;
      lastCommand = id;
      pending?.abort();
      const controller = new AbortController();
      pending = controller;
      const timer = window.setTimeout(() => controller.abort(), 12000);
      try {
        const options = { signal: controller.signal, cache: "no-store" as const };
        const me = await fetch("/api/auth/me", options);
        if (!me.ok || (await me.json()).user?.id !== account) { close(); return; }
        // Never open a URL sent by another device. Resolve only complete library entries.
        const res = await fetch("/api/videos", options);
        if (!res.ok) throw new Error();
        const video = videoSnapshot(await res.json(), []).find(item => item.path === path);
        if (!video) throw new Error();
        if (controller.signal.aborted) return;
        receiveCast?.(id);
        void playVideo(video, undefined, { id, position });
        navigateRef.current("/player");
      } catch {
        if (pending === controller && !lifecycle.signal.aborted) addToast({ type: "error", message: "Не удалось открыть присланное видео. Проверьте библиотеку и соединение." });
      } finally { window.clearTimeout(timer); }
    };
    const open = () => {
      if (!leader || lifecycle.signal.aborted || !navigator.onLine || !window.EventSource) return;
      close();
      const params = new URLSearchParams({ name: deviceName(account), clientKey });
      const connection = new EventSource("/api/devices/events?" + params);
      let token = "";
      stream = connection;
      connection.onmessage = event => {
        if (stream !== connection) return;
        try {
          const message = JSON.parse(event.data);
          if (message.type === "hello" && typeof message.id === "string") {
            identify(message.id);
            token = message.token;
          }
          if (message.type === "observe" && localConnection && token) {
            stopReports?.();
            stopReports = message.active ? observePlayback(account, localConnection, token) : undefined;
          }
          if (message.type === "control" && localConnection && token) controlPlayer(account, message);
          if (message.type === "play") void receive(message.id, message.path, message.position);
        } catch { /* Ignore incomplete frames. */ }
      };
      connection.onerror = () => { if (stream === connection) identify(""); };
    };
    const onStorage = (event: StorageEvent) => { if (event.key === nameKey(account)) open(); };
    const lead = async () => {
      if (lifecycle.signal.aborted) return;
      clientKey = deviceKey(account);
      leader = true;
      open();
      await new Promise<void>(resolve => lifecycle.signal.addEventListener("abort", () => resolve(), { once: true }));
    };
    if (navigator.locks) void navigator.locks.request(key, { signal: lifecycle.signal }, lead).catch(() => { if (!lifecycle.signal.aborted) void lead(); });
    else void lead();
    window.addEventListener(changed, open);
    window.addEventListener("storage", onStorage);
    window.addEventListener("online", open);
    window.addEventListener("offline", close);
    window.addEventListener("pagehide", close);
    const resume = () => { if (!stream || stream.readyState === EventSource.CLOSED) open(); };
    window.addEventListener("pageshow", resume);
    return () => {
      lifecycle.abort();
      pending?.abort();
      close();
      window.removeEventListener(changed, open);
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("online", open);
      window.removeEventListener("offline", close);
      window.removeEventListener("pagehide", close);
      window.removeEventListener("pageshow", resume);
    };
  }, [user?.id, playVideo, addToast, receiveCast]);
  return null;
}

function DevicePicker({ path, position = 0, videoRef, close }: CastRequest & { close: () => void }) {
  const account = useAuth().user!.id;
  const [target, setTarget] = useState<Device>();
  const dialog = useRef<HTMLDialogElement>(null);
  const [devices, setDevices] = useState<Device[] | null>();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const post = useRef<AbortController | null>(null);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => { post.current?.abort(); element.close(); };
  }, []);
  useEffect(() => {
    if (target) return;
    const controller = new AbortController();
    let timer: number;
    const update = async () => {
      const attempt = new AbortController();
      const abort = () => attempt.abort();
      controller.signal.addEventListener("abort", abort, { once: true });
      const timeout = window.setTimeout(abort, 8000);
      try {
        const response = await fetch("/api/devices/list", { signal: attempt.signal, cache: "no-store" });
        if (!response.ok) throw new Error();
        const data = await response.json();
        let own = localConnection;
        try { own ||= localStorage.getItem(connectionKey(account)) || ""; } catch { /* Storage is optional. */ }
        if (!controller.signal.aborted) setDevices(data.devices.filter((device: Device) => device.id !== own));
      } catch { if (!controller.signal.aborted) setDevices(null); }
      finally { window.clearTimeout(timeout); controller.signal.removeEventListener("abort", abort); }
      if (!controller.signal.aborted) timer = window.setTimeout(update, 3000);
    };
    void update();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [account, target]);
  const send = async (device: Device) => {
    if (!path) { setTarget(device); return; }
    setSending(true);
    setError("");
    const controller = new AbortController();
    post.current = controller;
    const timer = window.setTimeout(() => controller.abort(), 10000);
    try {
      const current = videoRef?.current;
      const response = await fetch("/api/devices/play", {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: controller.signal,
        body: JSON.stringify({ targetId: device.id, path, position: current && !current.ended ? current.currentTime : position }),
      });
      if (response.status !== 202) throw new Error();
      if (current && current === videoRef?.current) current.pause();
      setTarget(device);
    } catch { setError("Не удалось подтвердить отправку. Проверьте, что EVD открыт на втором устройстве."); }
    finally { window.clearTimeout(timer); setSending(false); }
  };
  return (
    <dialog ref={dialog} onCancel={close} aria-labelledby="cast-title" aria-describedby={target ? undefined : "cast-video"}
      className="surface fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-md space-y-4 [@media(max-height:650px)]:space-y-2 overflow-auto p-4 text-content backdrop:bg-black/60 sm:p-6">
      <div className="flex items-center justify-between gap-2">
        {target && <Button variant="ghost" size="icon" aria-label="Выбрать другой экран" onClick={() => { setDevices(undefined); setTarget(undefined); }}><ArrowLeft className="size-5" /></Button>}
        <h2 id="cast-title" className="section-title min-w-0 flex-1 truncate">{target ? target.name : path ? "На другом устройстве" : "Пульт"}</h2>
        <Button variant="ghost" size="icon" aria-label="Закрыть" onClick={close}><X className="size-5" /></Button>
      </div>
      {target ? <DeviceRemote targetId={target.id} /> : <>
        <p className="page-description [overflow-wrap:anywhere]" id="cast-video">{path ? getVideoTitle(path) : "Выберите экран, на котором открыт плеер EVD."}</p>
        <div className="space-y-2" aria-live="polite">
          {devices === null ? <p>Не удалось получить список устройств. Пробуем снова…</p> :
            !devices ? <p>Ищем устройства…</p> : !devices.length ?
            <p className="text-sm">Других экранов пока нет. Откройте EVD на телевизоре или компьютере под тем же аккаунтом и выйдите из комнаты совместного просмотра.</p>
            : devices.map(device => <Button variant="outline" key={device.id} className="h-auto min-h-12 w-full justify-start whitespace-normal" disabled={sending} onClick={() => void send(device)}>
              <MonitorPlay className="size-5 shrink-0 text-brand" /><span className="min-w-0 text-left [overflow-wrap:anywhere]">{device.name}</span>
            </Button>)}
        </div>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      </>}
    </dialog>
  );
}

export function DeviceButton({ path, position = 0, videoRef }: { path: string; position?: number; videoRef?: RefObject<HTMLVideoElement | null> }) {
  const open = useDeviceDialog();
  return (
    <Button size="icon" variant={videoRef ? "outline" : "ghost"} title="На другом устройстве" aria-label={`На другом устройстве: ${getVideoTitle(path)}`}
      aria-haspopup="dialog" className="shrink-0 text-brand" onClick={() => open({ path, position, videoRef })}><Cast aria-hidden="true" className="size-5" /></Button>
  );
}
