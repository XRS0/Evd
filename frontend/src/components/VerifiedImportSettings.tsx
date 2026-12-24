import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, LoaderCircle } from "lucide-react";
import { isForeground } from "../lib/foregroundPolling";
import { cn } from "../lib/utils";
import { Button } from "./ui/button";

const endpoint = "/api/settings/verified-import";
const statuses = {
  disabled: "Обработка выключена",
  waiting: "Ожидаем завершения новых загрузок",
  converting: "Обрабатываем видео",
  saved: "Видео сохранено в библиотеке",
  skipped: "Обработка пропущена",
  error: "Не удалось обработать видео",
};

type Settings = {
  enabled: boolean;
  canEdit: boolean;
  state: keyof typeof statuses;
  file?: string;
  message?: string;
};

export function VerifiedImportSettings() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [pending, setPending] = useState<"load" | "save" | null>("load");
  const [error, setError] = useState("");
  const [confirming, setConfirming] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const request = useRef<AbortController | null>(null);

  const run = useCallback(async (enabled?: boolean, background = false) => {
    const saving = enabled !== undefined;
    // A user action supersedes a status read. Polling never interrupts a save.
    if (request.current && !saving) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const timeout = window.setTimeout(() => controller.abort(), 15_000);
    if (!background) {
      setPending(saving ? "save" : "load");
      setError("");
      setConfirming(false);
    }
    let status = 0;
    try {
      const response = await fetch(endpoint, {
        signal: controller.signal, credentials: "include", cache: "no-store",
        ...(saving && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled }) }),
      });
      status = response.status;
      if (!response.ok) throw new Error();
      const data: Settings = await response.json();
      if (typeof data?.enabled !== "boolean" || typeof data.canEdit !== "boolean"
        || !Object.hasOwn(statuses, data.state) || (saving && data.enabled !== enabled)
        || (data.file != null && typeof data.file !== "string") || (data.message != null && typeof data.message !== "string")) {
        throw new Error();
      }
      if (request.current !== controller) return;
      setSettings(data);
      setError("");
    } catch {
      if (request.current !== controller) return;
      // The server might have applied a write before the connection failed.
      if (saving || status === 401 || status === 403) setSettings(null);
      setError(status === 401 ? "Сеанс истёк. Войдите в аккаунт снова."
        : status === 403 ? "Настройку может менять только владелец сервера."
        : saving ? "Не удалось подтвердить изменение. Обновите статус, чтобы проверить настройку."
        : "Не удалось получить статус обработки. Проверьте подключение и повторите попытку.");
    } finally {
      window.clearTimeout(timeout);
      if (request.current === controller) {
        request.current = null;
        setPending(null);
        if (saving) requestAnimationFrame(() => toggle.current?.focus({ preventScroll: true }));
      }
    }
  }, []);

  useEffect(() => {
    void run();
    return () => { request.current?.abort(); request.current = null; };
  }, [run]);

  useEffect(() => {
    if (!settings?.enabled || pending) return;
    const refresh = () => { if (isForeground()) void run(undefined, true); };
    const timer = window.setInterval(refresh, settings.state === "converting" ? 5_000 : 15_000);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("online", refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("online", refresh);
    };
  }, [settings?.enabled, settings?.state, pending, run]);

  const cancel = () => {
    setConfirming(false);
    toggle.current?.focus();
  };

  return <section aria-labelledby="verified-import-heading" className="surface col-span-full min-w-0 space-y-4 p-4 sm:p-6">
    <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
      <h2 id="verified-import-heading" className="section-title">Автообработка торрентов</h2>
      {settings && <button type="button" ref={toggle} role="switch" aria-checked={settings.enabled}
        aria-labelledby="verified-import-heading" aria-describedby="verified-import-description"
        disabled={!settings.canEdit || !!pending}
        onClick={() => settings.enabled ? void run(false) : setConfirming(!confirming)}
        className="focus-ring inline-flex min-h-11 items-center gap-3 rounded-xl text-sm font-medium disabled:cursor-not-allowed">
        <span className={settings.enabled ? "text-brand" : "text-content-muted"}>{settings.enabled ? "Включено" : "Выключено"}</span>
        <span aria-hidden className={cn("flex h-6 w-11 items-center rounded-full p-0.5 transition-colors",
          settings.enabled ? "bg-primary" : "bg-content-muted", (!settings.canEdit || pending) && "opacity-60")}>
          <span className={cn("size-5 rounded-full bg-white shadow-sm motion-safe:transition-transform", settings.enabled && "translate-x-5")} />
        </span>
      </button>}
    </header>
    <div id="verified-import-description" className="page-description space-y-2">
      <p>Сервер заменит MKV на MP4 в торрентах, добавленных после включения. Настройка общая для всех пользователей.</p>
      <p>Обработка начнётся, когда полностью скачаются все видео в торренте. Если выбрать часть сезона, раздача останется в списке. Остальные серии можно будет докачать позже.</p>
      <p>Сервер сохранит качество видео, все озвучки и субтитры. После проверки MP4 он снимет торрент с раздачи и удалит исходный MKV. При несовместимости оригинал останется.</p>
      {settings && !settings.canEdit && <p className="font-medium text-content">Изменить настройку может только владелец сервера.</p>}
    </div>
    {confirming && settings?.canEdit && !settings.enabled && <div role="group" aria-labelledby="verified-import-confirm" aria-describedby="verified-import-warning"
      onKeyDown={event => { if (event.key === "Escape") cancel(); }} className="space-y-3 border-t border-divider pt-4">
      <h3 id="verified-import-confirm" className="text-sm font-semibold">Включить автообработку для всего сервера?</h3>
      <p id="verified-import-warning" className="page-description">Сервер будет автоматически удалять исходные MKV после проверки копий MP4. Выключение этой настройки не вернёт удалённые файлы.</p>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Button type="button" variant="outline" autoFocus onClick={cancel}>Отмена</Button>
        <Button type="button" onClick={() => void run(true)}>Включить автообработку</Button>
      </div>
    </div>}
    <div role="status" aria-atomic="true" className={cn("space-y-1 text-sm empty:hidden [overflow-wrap:anywhere]",
      !pending && settings?.state === "disabled" && !settings.file && !settings.message && "sr-only")}>
      {pending ? <p className="flex items-center gap-2 text-content-muted">
        <LoaderCircle aria-hidden className="size-4 shrink-0 animate-spin" />{pending === "save" ? "Сохраняем настройку…" : "Проверяем статус…"}
      </p> : settings && <>
        <p className={cn("flex items-center gap-2 font-medium",
          settings.state === "saved" ? "text-success" : settings.state === "error" ? "text-destructive"
            : settings.state === "skipped" ? "text-warning" : "text-content-muted")}>
          {settings.state === "converting" && <LoaderCircle aria-hidden className="size-4 shrink-0 animate-spin text-brand" />}
          {settings.state === "saved" && <CheckCircle2 aria-hidden className="size-4 shrink-0" />}
          {settings.state === "error" && <AlertCircle aria-hidden className="size-4 shrink-0" />}
          {statuses[settings.state]}
        </p>
        {settings.file && <p>{settings.file}</p>}
        {settings.message && <p className="text-content-muted">{settings.message}</p>}
      </>}
    </div>
    {error && <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <p role="alert" className="text-sm text-destructive">{error}</p>
      <Button type="button" variant="outline" className="shrink-0" onClick={() => void run()}>Обновить статус</Button>
    </div>}
  </section>;
}
