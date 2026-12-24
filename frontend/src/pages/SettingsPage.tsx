import { DeviceSettings } from "../components/Devices";
import { useEffect, useState } from "react";
import { AlertCircle, CheckCircle2, Moon, RefreshCw, Sun, Trash2 } from "lucide-react";
import { Button } from "../components/ui/button";
import { YouTubeProxySettings } from "../components/YouTubeProxySettings";
import { VerifiedImportSettings } from "../components/VerifiedImportSettings";
import { useAppContext, useTorrents, useWatchHistory, useHistorySync } from "../contexts/AppContext";
import { cn } from "../lib/utils";

const SYNC_LABELS = {
  idle: "Изменения ожидают синхронизации",
  syncing: "Синхронизация…",
  synced: "Синхронизировано с сервером",
  offline: "Нет сети. Изменения сохранены в браузере.",
  error: "Не удалось завершить синхронизацию",
};

export function SettingsPage() {
  const { theme, setTheme, addToast } = useAppContext();
  const { transmissionStatus, transmissionError } = useTorrents();
  const { watchHistory, clearWatchHistory } = useWatchHistory();
  const { historySync, retryHistorySync } = useHistorySync();
  const [confirmClear, setConfirmClear] = useState(false);
  const historyCount = watchHistory.length;
  useEffect(() => {
    if (window.location.hash === "#youtube-proxy-heading") {
      document.getElementById("youtube-proxy-heading")?.scrollIntoView({ block: "center" });
    }
  }, []);

  return (
    <div className="grid w-full max-w-4xl grid-cols-12 gap-y-4 sm:gap-y-6">
      <h1 className="page-title col-span-full">Настройки</h1>

      <section aria-labelledby="appearance-heading" className="surface col-span-full flex min-w-0 flex-col gap-4 p-4 sm:flex-row sm:items-center sm:justify-between sm:p-6">
        <div>
          <h2 id="appearance-heading" className="section-title">Оформление</h2>
          <p className="page-description mt-1">Тема сохранится в этом браузере.</p>
        </div>
        <fieldset className="min-w-0 shrink-0">
          <legend className="sr-only">Тема приложения</legend>
          <div className="grid grid-cols-2 gap-1 rounded-2xl border border-divider bg-layout p-1">
            {(["light", "dark"] as const).map(option => (
              <label key={option} className="relative cursor-pointer">
                <input
                  type="radio"
                  name="interface-theme"
                  value={option}
                  checked={theme === option}
                  onChange={() => setTheme(option)}
                  className="peer sr-only"
                />
                <span className="flex min-h-11 items-center justify-center gap-2 rounded-xl px-2 text-sm font-medium text-content-muted transition-colors hover:text-content peer-checked:bg-nav-active peer-checked:font-semibold peer-checked:text-nav-ink peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-ring sm:px-4">
                  {option === "light" ? <Sun aria-hidden="true" className="size-4" /> : <Moon aria-hidden="true" className="size-4" />}
                  {option === "light" ? "Светлая" : "Тёмная"}
                </span>
              </label>
            ))}
          </div>
        </fieldset>
      </section>

      <DeviceSettings />
      <YouTubeProxySettings />

      <section aria-labelledby="connection-heading" className="surface col-span-full min-w-0 space-y-2 p-4 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="connection-heading" className="section-title">Transmission</h2>
          <span role="status" className={cn("inline-flex items-center gap-2 text-sm font-medium",
            transmissionStatus === "online" ? "text-success" : transmissionStatus === "error" ? "text-destructive" : "text-content-muted")}>
            {transmissionStatus === "error" ? <AlertCircle aria-hidden="true" className="size-4" />
              : <span aria-hidden="true" className="size-2 rounded-full bg-current" />}
            {transmissionStatus === "online" ? "Подключено" : transmissionStatus === "error" ? "Ошибка подключения" : "Нет связи"}
          </span>
        </div>
        <p className="page-description">Подключение для загрузки и раздачи торрентов настраивается на сервере.</p>
        {transmissionStatus === "error" && (
          <p className="text-sm leading-5 text-destructive [overflow-wrap:anywhere]">{transmissionError || "Проверьте настройки Transmission на сервере."}</p>
        )}
      </section>

      <VerifiedImportSettings />

      <section aria-labelledby="history-heading" className="surface col-span-full min-w-0 space-y-4 p-4 sm:p-6">
        <header className="space-y-2">
          <h2 id="history-heading" className="section-title">История просмотра</h2>
          <p className="page-description">История и список «Смотреть позже» доступны без сети. После подключения изменения появятся на других устройствах с тем же аккаунтом.</p>
        </header>
        <div className="flex min-w-0 flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <p role="status" className={cn("flex items-center gap-2 text-sm font-medium",
              historySync.state === "error" && "text-destructive", historySync.state === "offline" && "text-warning")}>
              {historySync.state === "synced" && <CheckCircle2 aria-hidden="true" className="size-4 shrink-0 text-success" />}
              {historySync.state === "error" && <AlertCircle aria-hidden="true" className="size-4 shrink-0" />}
              {SYNC_LABELS[historySync.state]}
            </p>
            {historySync.error && <p className="mt-2 text-sm leading-5 text-destructive [overflow-wrap:anywhere]">{historySync.error}</p>}
          </div>
          <Button type="button" variant="outline" className="shrink-0 px-3" disabled={historySync.state === "syncing"} onClick={retryHistorySync}>
            <RefreshCw aria-hidden="true" className={cn("size-4", historySync.state === "syncing" && "animate-spin")} />
            {historySync.state === "synced" ? "Проверить обновления" : "Повторить синхронизацию"}
          </Button>
        </div>

        <div className="border-t border-divider pt-4">
          {confirmClear && historyCount > 0 ? (
            <div role="group" aria-labelledby="clear-history-heading" onKeyDown={event => {
              if (event.key === "Escape") setConfirmClear(false);
            }}>
              <p id="clear-history-heading" className="text-sm font-semibold">Очистить историю аккаунта?</p>
              <p className="page-description mt-2">После синхронизации позиции просмотра и отметки «Просмотрено» исчезнут на всех устройствах аккаунта. Видео и список «Смотреть позже» останутся.</p>
              <div className="mt-4 flex flex-col gap-2 sm:flex-row">
                <Button type="button" variant="outline" autoFocus onClick={() => setConfirmClear(false)}>Оставить историю</Button>
                <Button
                  type="button"
                  variant="destructive"
                  onClick={() => {
                    clearWatchHistory();
                    setConfirmClear(false);
                    addToast({ type: "success", message: "История очищена здесь. Изменение синхронизируется при подключении." });
                  }}
                >
                  Очистить историю
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
              <p className="text-sm text-content-muted">
                {historyCount ? <>Записей в истории <span className="ml-1 font-semibold tabular-nums text-content">{historyCount}</span></>
                  : "История пуста. Начните просмотр, чтобы сохранить позицию."}
              </p>
              <Button type="button" variant="outline" className="shrink-0 text-destructive hover:border-destructive/50 hover:bg-destructive/5" disabled={!historyCount} onClick={() => setConfirmClear(true)}>
                <Trash2 aria-hidden="true" className="size-4" />
                Очистить историю
              </Button>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
