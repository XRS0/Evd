import { DeviceProvider, useDeviceDialog } from "./Devices";
import { Suspense, useEffect, useRef, useState } from "react";
import { Link, NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import { AlertCircle, LibraryBig, CheckCircle2, DownloadCloud, Info, LayoutGrid, LogOut, Moon, PanelLeftClose, PanelLeftOpen, PlayCircle, Settings, Sun, TvMinimalPlay, Users, X } from "lucide-react";
import { useAuth } from "../contexts/AuthContext";
import { useAppContext } from "../contexts/AppContext";
import { cn } from "../lib/utils";
import { Brand } from "./Brand";
import { WatchTogetherSession } from "./WatchTogetherSession";

const primaryPages = [
  { path: "/overview", label: "Главная", mobile: "Главная", icon: LayoutGrid, description: "Новые видео, история и отложенные фильмы." },
  { path: "/library", label: "Библиотека", mobile: "Видео", icon: LibraryBig, description: "Поиск, загрузка и просмотр видео." },
  { path: "/torrents", label: "Торренты", mobile: "Торренты", icon: DownloadCloud, description: "Выбор файлов и управление загрузками." },
  { path: "/player", label: "Плеер", mobile: "Плеер", icon: PlayCircle, description: "Воспроизведение видео с выбором дорожек и субтитров." },
  { path: "/watch-together", label: "Смотреть вместе", mobile: "Вместе", icon: Users, description: "Синхронный просмотр с друзьями и чат комнаты." },
];
const settings = { path: "/settings", label: "Настройки", mobile: "Настройки", icon: Settings, description: "Оформление, подключение и история просмотра." };
export const navigation = [...primaryPages, settings];

const toastIcons = { success: CheckCircle2, error: AlertCircle, info: Info };

function MenuEntry({ item, mode, unread = 0 }: {
  item: typeof navigation[number];
  mode: "wide" | "compact" | "mobile";
  unread?: number;
}) {
  const count = item.path === "/watch-together" ? unread : 0;
  return (
    <NavLink to={item.path}
      aria-label={count ? `${item.label}, непрочитанных сообщений: ${count}` : item.label}
      title={mode === "compact" ? item.label : undefined}
      className={({ isActive }) => cn(
        "focus-ring relative flex min-w-0 items-center rounded-xl font-medium transition-colors",
        mode === "mobile" ? "h-[52px] flex-1 flex-col justify-center gap-1 rounded-2xl text-[10px] min-[375px]:text-[11px]" :
          mode === "compact" ? "mx-auto size-12 justify-center" : "min-h-12 gap-3 px-3 text-sm",
        isActive ? "bg-nav-active font-semibold text-nav-ink" :
          mode === "mobile" ? "text-content-muted hover:bg-panel-hover hover:text-content" : "text-content hover:bg-panel-hover",
      )}>
      <item.icon className="size-5 shrink-0" aria-hidden="true" />
      {mode !== "compact" && <span>{mode === "mobile" ? item.mobile : item.label}</span>}
      {count > 0 && <span aria-hidden="true" className={cn(
        "inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-semibold text-primary-foreground",
        mode === "wide" ? "ml-auto" : "absolute right-0 top-0",
      )}>{count > 99 ? "99+" : count}</span>}
    </NavLink>
  );
}

export function Layout() {
  const { user } = useAuth();
  return <DeviceProvider key={user?.id}><LayoutContent /></DeviceProvider>;
}

function LayoutContent() {
  const openDevice = useDeviceDialog();
  const { user, logout } = useAuth();
  const { theme, setTheme, toasts, removeToast } = useAppContext();
  const navigate = useNavigate();
  const location = useLocation();
  const scrollRef = useRef<HTMLDivElement>(null);
  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem("evd-sidebar-collapsed") === "true"; } catch { return false; }
  });
  const [signingOut, setSigningOut] = useState(false);
  const [watchUnread, setWatchUnread] = useState(0);

  useEffect(() => { scrollRef.current?.scrollTo({ top: 0 }); }, [location.pathname]);
  useEffect(() => {
    try { localStorage.setItem("evd-sidebar-collapsed", String(collapsed)); } catch { /* Navigation still works without storage. */ }
  }, [collapsed]);

  const signOut = async () => {
    if (signingOut) return;
    setSigningOut(true);
    await logout();
    navigate("/auth", { replace: true });
  };

  const mode = collapsed ? "compact" : "wide";
  const toggleLabel = collapsed ? "Развернуть меню" : "Свернуть меню";
  const themeLabel = theme === "dark" ? "Светлая тема" : "Тёмная тема";
  const ThemeIcon = theme === "dark" ? Sun : Moon;
  const toggleTheme = () => setTheme(theme === "dark" ? "light" : "dark");
  const logoutButton = (
    <button type="button" className="icon-control" aria-label="Выйти" title="Выйти" disabled={signingOut} onClick={() => void signOut()}>
      <LogOut aria-hidden className="size-5" />
    </button>
  );

  return (
    <div className="relative flex h-dvh w-full overflow-hidden bg-layout text-content">
      <a href="#main-content" className="sr-only z-[100] rounded-xl bg-primary px-4 py-3 text-sm font-semibold text-primary-foreground focus:not-sr-only focus:absolute focus:left-4 focus:top-4">К содержимому</a>
      <aside aria-label="Боковая панель" className={cn(
        "my-4 ml-4 hidden h-[calc(100dvh-2rem)] shrink-0 flex-col rounded-3xl border border-divider bg-panel lg:flex",
        collapsed ? "w-20 px-2" : "w-64 px-4",
      )}>
        <div className={cn("flex shrink-0 items-center border-b border-divider py-5", collapsed ? "flex-col gap-3" : "justify-between pl-2")}>
          <Link to="/overview" aria-label="Edge Video Deck, на главную" className="flex rounded-xl"><Brand compact={collapsed} /></Link>
          <button type="button" className="icon-control" aria-label={toggleLabel} title={toggleLabel} aria-expanded={!collapsed}
            onClick={() => setCollapsed(value => !value)}>
            {collapsed ? <PanelLeftOpen aria-hidden className="size-5" /> : <PanelLeftClose aria-hidden className="size-5" />}
          </button>
        </div>
        <div className="-mx-1 flex min-h-0 flex-1 flex-col overflow-y-auto px-1 py-5">
          <nav aria-label="Основное меню" className="space-y-1">
            {primaryPages.map(item => <MenuEntry key={item.path} item={item} mode={mode} unread={watchUnread} />)}
          </nav>
          <div className="my-4 space-y-1 border-t border-divider pt-4">
            <button type="button" aria-label="Пульт" aria-haspopup="dialog" title="Пульт" onClick={() => openDevice({})}
              className={cn("focus-ring flex h-12 items-center gap-3 rounded-xl text-sm font-medium transition-colors hover:bg-panel-hover",
                collapsed ? "mx-auto w-12 justify-center" : "w-full px-3")}>
              <TvMinimalPlay aria-hidden className="size-5" />{!collapsed && "Пульт"}
            </button>
            <MenuEntry item={settings} mode={mode} />
            <button type="button" aria-label={themeLabel} title={collapsed ? themeLabel : undefined} onClick={toggleTheme}
              className={cn("focus-ring flex h-12 items-center gap-3 rounded-xl text-sm font-medium transition-colors hover:bg-panel-hover",
                collapsed ? "mx-auto w-12 justify-center" : "w-full px-3")}>
              <ThemeIcon aria-hidden className="size-5" />{!collapsed && themeLabel}
            </button>
          </div>
          <div className={cn("mt-auto flex items-center gap-3 border-t border-divider pt-4", collapsed ? "flex-col" : "pl-2")}>
            <span aria-hidden="true" className="flex size-10 shrink-0 items-center justify-center rounded-full bg-primary text-sm font-bold uppercase text-primary-foreground">{user?.username.charAt(0)}</span>
            {!collapsed && <div className="min-w-0 flex-1">
              <p title={user?.username} className="truncate text-sm font-semibold">{user?.username}</p>
              <p className="mt-1 text-xs text-content-muted">Мой профиль</p>
            </div>}
            {logoutButton}
          </div>
        </div>
      </aside>

      <div ref={scrollRef} className="relative min-w-0 flex-1 overflow-y-auto overscroll-y-contain scroll-pt-20 scroll-pb-28 lg:scroll-pt-8 lg:scroll-pb-8">
        <header className="sticky top-0 z-40 flex h-16 items-center justify-between gap-2 bg-layout/95 px-4 backdrop-blur-md sm:px-6 lg:hidden">
          <Link to="/overview" aria-label="Edge Video Deck, на главную" className="flex shrink-0 rounded-xl max-[374px]:hidden"><Brand size="sm" /></Link>
          <Link to="/overview" aria-label="Edge Video Deck, на главную" className="flex shrink-0 rounded-xl min-[375px]:hidden"><Brand size="sm" compact /></Link>
          <div className="flex items-center gap-1">
            <button type="button" className="icon-control" aria-label="Пульт" aria-haspopup="dialog" title="Пульт" onClick={() => openDevice({})}>
              <TvMinimalPlay aria-hidden className="size-5" />
            </button>
            <button type="button" className="icon-control" aria-label={themeLabel} onClick={toggleTheme}>
              <ThemeIcon aria-hidden className="size-5" />
            </button>
            <NavLink to={settings.path} aria-label={settings.label} className="icon-control"><Settings aria-hidden className="size-5" /></NavLink>
            {logoutButton}
          </div>
        </header>
        <main id="main-content" tabIndex={-1} className="mx-auto w-full max-w-[1200px] px-4 pt-4 pb-[calc(7rem+env(safe-area-inset-bottom))] outline-none sm:px-6 sm:pt-6 lg:p-8">
          <WatchTogetherSession key={user?.id} onUnreadChange={setWatchUnread}>
            <Suspense fallback={<p role="status" className="py-8 text-sm text-content-muted">Загрузка…</p>}>
              <Outlet />
            </Suspense>
          </WatchTogetherSession>
        </main>
      </div>

      <nav aria-label="Нижнее меню" className="absolute inset-x-2 bottom-[calc(1rem+env(safe-area-inset-bottom))] z-50 mx-auto flex h-[68px] max-w-md items-center rounded-3xl border border-divider bg-panel/95 px-2 shadow-[var(--floating-shadow)] backdrop-blur-md sm:inset-x-4 lg:hidden">
        {primaryPages.map(item => <MenuEntry key={item.path} item={item} mode="mobile" unread={watchUnread} />)}
      </nav>

      {toasts.length > 0 && <div aria-label="Уведомления" className="pointer-events-none fixed right-4 bottom-[calc(6rem+env(safe-area-inset-bottom))] z-[80] flex w-[calc(100%-2rem)] max-w-sm flex-col gap-2 lg:right-6 lg:bottom-6">
        {toasts.map(toast => {
          const Icon = toastIcons[toast.type];
          return (
            <div key={toast.id} role={toast.type === "error" ? "alert" : "status"}
              className="pointer-events-auto flex items-center gap-3 rounded-2xl border border-divider bg-panel py-2 pr-2 pl-4 shadow-[var(--floating-shadow)]">
              <Icon aria-hidden className={cn("size-5 shrink-0", toast.type === "success" ? "text-success" : toast.type === "error" ? "text-destructive" : "text-brand")} />
              <p className="min-w-0 flex-1 py-1 text-sm leading-relaxed [overflow-wrap:anywhere]">{toast.message}</p>
              <button type="button" className="icon-control" aria-label="Скрыть уведомление" onClick={() => removeToast(toast.id)}>
                <X aria-hidden className="size-4" />
              </button>
            </div>
          );
        })}
      </div>}
    </div>
  );
}
