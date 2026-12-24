import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, LoaderCircle } from "lucide-react";
import { Button } from "./ui/button";
import { Select } from "./ui/select";

type Settings = { port: number; ports: number[] };
type Action = "load" | "check" | "save";
const endpoint = "/api/settings/youtube-proxy";
const isPort = (value: number) => Number.isInteger(value) && value > 0 && value <= 65535;

function failureMessage(action: Action, status?: number) {
  if (status === 401) return "Сеанс истёк. Войдите в аккаунт снова.";
  if (action === "load") return "Не удалось получить список портов. Проверьте подключение и повторите попытку.";
  if (status === 400) return "Сервер больше не разрешает этот порт. Обновите список.";
  if (status === 503) return "YouTube недоступен через этот порт. Выберите другой или повторите проверку позже.";
  if (action === "save") return status === 500
    ? "Сервер не смог сохранить порт. Попробуйте ещё раз."
    : "Не удалось подтвердить сохранение. Обновите список, чтобы проверить текущий порт.";
  return "Не удалось проверить подключение к YouTube. Повторите попытку позже.";
}

export function YouTubeProxySettings() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [pending, setPending] = useState<Action | null>("load");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const request = useRef<AbortController | null>(null);

  const run = useCallback(async (action: Action, port?: number) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const timeout = window.setTimeout(() => controller.abort(), 30000);
    setPending(action);
    setError("");
    setNotice("");
    try {
      const response = await fetch(action === "check" ? endpoint + "/check" : endpoint, {
        credentials: "include", cache: "no-store", signal: controller.signal,
        ...(action === "load" ? {} : {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ port }),
        }),
      });
      if (request.current !== controller) return;
      if (!response.ok) {
        setError(failureMessage(action, response.status));
        return;
      }
      const data: Settings = await response.json();
      if (request.current !== controller) return;
      if (!Array.isArray(data?.ports) || !data.ports.every(isPort) || !data.ports.includes(data.port)
          || (action !== "load" && data.port !== port)) {
        setError("Сервер вернул некорректный список портов. Повторите запрос.");
        return;
      }
      if (action === "check") {
        // A successful check reports the tested port, not the current server setting.
        setNotice(`YouTube ответил через порт ${data.port}. Доступ к ролику проверяется по ссылке в библиотеке.`);
      } else {
        setSettings(data);
        setSelected(data.port);
        if (action === "save") setNotice(`Порт ${data.port} проверен и сохранён.`);
      }
    } catch {
      if (request.current === controller) setError(failureMessage(action));
    } finally {
      window.clearTimeout(timeout);
      if (request.current === controller) {
        request.current = null;
        setPending(null);
      }
    }
  }, []);

  useEffect(() => {
    void run("load");
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [run]);

  return (
    <section aria-labelledby="youtube-proxy-heading" className="surface col-span-full flex min-w-0 flex-col gap-4 p-4 sm:p-6">
      <header className="space-y-2">
        <h2 id="youtube-proxy-heading" className="section-title">Загрузки с YouTube</h2>
        <p className="page-description">Сервер проверит доступ к YouTube перед сохранением. Новый порт будет действовать для всех пользователей со следующей загрузки.</p>
      </header>
      {settings && selected !== null && (
        <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
          <div className="min-w-0 space-y-2 sm:w-56">
            <label htmlFor="youtube-proxy-port" className="block text-sm font-medium">Порт прокси SOCKS5</label>
            <Select id="youtube-proxy-port" value={selected} disabled={pending !== null && pending !== "check"}
              className="tabular-nums" aria-describedby={error ? "proxy-error" : "proxy-status"}
              onChange={event => {
                request.current?.abort();
                request.current = null;
                setPending(null);
                setSelected(Number(event.target.value));
                setError("");
                setNotice("");
              }}>
              {settings.ports.map(port => <option key={port} value={port}>{port}</option>)}
            </Select>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <Button type="button" className="px-2 sm:px-4" variant="outline" disabled={pending !== null} onClick={() => void run("check", selected)}>
              {pending === "check" ? "Проверяем…" : "Проверить"}
            </Button>
            <Button type="button" className="px-2 sm:px-4" disabled={pending !== null || selected === settings.port} onClick={() => void run("save", selected)}>
              {pending === "save" ? "Сохраняем…" : "Сохранить"}
            </Button>
          </div>
        </div>
      )}
      <p id="proxy-status" role="status" className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm tabular-nums text-content-muted empty:hidden">
        {pending === "load" ? <span className="inline-flex items-center gap-2">
          <LoaderCircle aria-hidden="true" className="size-4 shrink-0 animate-spin" />Загружаем список портов…
        </span> : settings && settings.port !== selected && <span>Текущий порт — {settings.port}.</span>}
        {notice && <span className="inline-flex items-center gap-2 text-success"><CheckCircle2 aria-hidden="true" className="size-4 shrink-0" />{notice}</span>}
      </p>
      {error && <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <p role="alert" id="proxy-error" className="flex items-start gap-2 text-sm leading-5 text-destructive">
          <AlertCircle aria-hidden="true" className="mt-0.5 size-4 shrink-0" />{error}
        </p>
        <Button type="button" className="shrink-0" variant="outline" onClick={() => void run("load")}>{settings ? "Обновить список" : "Повторить"}</Button>
      </div>}
    </section>
  );
}
