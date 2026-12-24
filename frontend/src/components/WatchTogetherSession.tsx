import { TvScreen } from "./TvScreen";
import { DeviceReceiver } from "./Devices";
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { LogOut, Users, Volume2, VolumeX } from "lucide-react";
import { useAuth } from "../contexts/AuthContext";
import { Button, buttonVariants } from "./ui/button";
import { EMPTY_ROOM_RUNTIME, readinessLabels } from "../lib/watchRoom";

const WatchTogetherPage = lazy(() => import("../pages/WatchTogetherPage").then(m => ({ default: m.WatchTogetherPage })));

export function WatchTogetherSession({ children, onUnreadChange }: { children: ReactNode; onUnreadChange: (count: number) => void }) {
  const { user } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const locationRef = useRef(location);
  locationRef.current = location;
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [runtime, setRuntime] = useState(EMPTY_ROOM_RUNTIME);
  useEffect(() => { onUnreadChange(runtime.unreadCount); }, [runtime.unreadCount, onUnreadChange]);
  // Per tab and per account: another browser tab can watch a different room.
  const storageKey = `evd-watch-room:${user?.id}`;
  const [savedRoom, setSavedRoom] = useState(() => {
    try { return sessionStorage.getItem(storageKey) || ""; } catch { return ""; }
  });
  const visible = location.pathname === "/watch-together";
  const invitedRoom = visible ? new URLSearchParams(location.search).get("hub") : null;
  const roomId = invitedRoom ?? savedRoom;
  const roomLink = `/watch-together?hub=${encodeURIComponent(roomId)}`;

  useEffect(() => {
    setSavedRoom(roomId);
    try {
      if (roomId) sessionStorage.setItem(storageKey, roomId);
      else sessionStorage.removeItem(storageKey);
    } catch { /* In-memory navigation still works when browser storage is unavailable. */ }
  }, [roomId, storageKey]);

  useEffect(() => {
    if (visible && invitedRoom === null && roomId) navigate(roomLink, { replace: true });
  }, [visible, invitedRoom, roomId, roomLink, navigate]);

  const joinRoom = useCallback((id: string) => {
    setSavedRoom(id);
    if (locationRef.current.pathname === "/watch-together") navigate(`/watch-together?hub=${encodeURIComponent(id)}`);
  }, [navigate]);

  const leaveRoom = useCallback(() => {
    setSavedRoom("");
    setRuntime(EMPTY_ROOM_RUNTIME);
    onUnreadChange(0);
    try { sessionStorage.removeItem(storageKey); } catch { /* The in-memory session is still cleared. */ }
    if (locationRef.current.pathname === "/watch-together") navigate("/watch-together", { replace: true });
  }, [navigate, storageKey, onUnreadChange]);

  const preparationLabel = runtime.preparationPhase === "checking" ? "Проверяем совместимость"
    : runtime.preparationPhase === "queued" ? "В очереди подготовки"
      : runtime.preparationPhase === "converting" ? "Преобразуем на сервере"
        : runtime.preparationPhase === "finalizing" ? "Завершаем подготовку"
          : runtime.preparationPhase === "loading" ? "Загружаем на устройство" : "";
  const status = runtime.connection === "error" ? "Комната требует внимания"
    : runtime.connection !== "connected" ? runtime.connection === "reconnecting" ? "Восстанавливаем соединение" : "Подключаемся к комнате"
      : runtime.localStatus === "error" || runtime.localStatus === "blocked" ? `Ваш плеер: ${readinessLabels[runtime.localStatus]}`
        : preparationLabel ? runtime.hasVideo && runtime.status === "playing" && runtime.localStatus === "ready" ? `Играет текущая версия · ${preparationLabel.toLowerCase()}` : preparationLabel
          : runtime.status === "buffering" ? "Ждём готовности участников"
            : runtime.status === "ended" ? "Просмотр завершён"
              : runtime.localStatus !== "ready" ? `Ваш плеер: ${readinessLabels[runtime.localStatus]}`
                : runtime.status === "paused" ? "Общая пауза" : "Играет в комнате";
  const muted = runtime.muted || runtime.volume === 0;

  return <>
    {!visible && roomId && <section aria-label="Совместный просмотр" className="@container surface mb-6 min-w-0 p-4">
      <div className="flex min-w-0 flex-col gap-4 @min-[800px]:flex-row @min-[800px]:items-center">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <Users aria-hidden="true" className="size-5 shrink-0 text-brand" />
          <div className="min-w-0">
            <p title={runtime.title} className="truncate text-sm font-semibold">{runtime.title || "Смотрим вместе"} <span className="font-normal text-content-muted">· {roomId}</span></p>
            <p role="status" className="mt-1 text-sm text-content-muted">{status}</p>
          </div>
        </div>
        <div className="flex min-w-0 items-center gap-2">
          <button type="button" disabled={!runtime.hasVideo} aria-pressed={muted} aria-label={muted ? "Включить звук только у меня" : "Выключить звук только у меня"} title="Не влияет на других зрителей" onClick={() => { const video = videoRef.current; if (video) { if (muted && video.volume === 0) video.volume = 0.8; video.muted = !muted; } }}
            className="icon-control">
            {muted ? <VolumeX aria-hidden="true" className="size-5" /> : <Volume2 aria-hidden="true" className="size-5" />}
          </button>
          <label className="inline-flex min-h-11 min-w-0 grow items-center gap-2 text-sm text-content-muted">
            <span className="sr-only">Громкость только у меня</span>
            <input type="range" min="0" max="1" step="0.05" value={runtime.volume} disabled={!runtime.hasVideo} onChange={event => { const video = videoRef.current; if (video) { video.volume = Number(event.target.value); if (video.volume > 0) video.muted = false; } }} className="focus-ring h-11 min-w-0 flex-1 @min-[800px]:w-24 @min-[800px]:flex-none" />
            <span className="w-10 text-right tabular-nums">{Math.round(runtime.volume * 100)}%</span>
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link to={roomLink} className={buttonVariants({ className: "grow" })}>
            Вернуться в комнату
            {runtime.unreadCount > 0 && <span className="rounded-full bg-white/20 px-2 py-0.5 text-xs tabular-nums" aria-label={`Непрочитанных сообщений: ${runtime.unreadCount}`}>{runtime.unreadCount > 99 ? "99+" : runtime.unreadCount}</span>}
          </Link>
          <Button variant="ghost" className="grow text-destructive hover:bg-destructive/5 hover:text-destructive" onClick={leaveRoom}>
            <LogOut aria-hidden="true" className="size-4" />Выйти из комнаты
          </Button>
        </div>
      </div>
      <p className="mt-2 text-xs leading-relaxed text-content-muted">Громкость меняется только у вас. Пауза для всех доступна в комнате.</p>
    </section>}
    <TvScreen available={!roomId}>
      {!roomId && <DeviceReceiver />}
      {!visible && children}
    </TvScreen>
    {/* Keep the same media element, draft and SSE subscription across site routes. */}
    {(visible || roomId) && <div hidden={!visible}>
      <Suspense fallback={<p role="status">Подключаемся…</p>}>
        <WatchTogetherPage roomId={roomId} onRoomChange={joinRoom} onLeave={leaveRoom} visible={visible} videoRef={videoRef} onRuntimeChange={setRuntime} />
      </Suspense>
    </div> }
  </>;
}
