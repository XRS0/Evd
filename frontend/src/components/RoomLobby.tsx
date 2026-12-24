import { memo } from "react";
import { AlertCircle, CheckCircle2, Loader2, Play, ShieldCheck, Users } from "lucide-react";
import { Button } from "./ui/button";
import type { PreparationStatus } from "../lib/prepareVideoSource";
import { readinessLabels, type RoomMember, type RoomSnapshot } from "../lib/watchRoom";

interface RoomLobbyProps {
  members: RoomMember[];
  status: RoomSnapshot["status"];
  ownerId: string;
  basePositionSec: number;
  waitForEveryone: boolean;
  userId?: string;
  canControl: boolean;
  pending: boolean;
  connected: boolean;
  localStatus: RoomMember["status"];
  preparation: PreparationStatus | null;
  canPrepare: boolean;
  onPrepare: () => void;
  onStart: () => void;
  onRetry: () => void;
}

export const RoomLobby = memo(function RoomLobby({ members, status, ownerId, basePositionSec, waitForEveryone, userId, canControl, pending, connected, localStatus, preparation, canPrepare, onPrepare, onStart, onRetry }: RoomLobbyProps) {
  const present = members.filter(member => member.status !== "away");
  const readyCount = present.filter(member => member.status === "ready").length;
  const waiting = present.filter(member => member.status !== "ready");
  const beforeStart = basePositionSec < 1 && status !== "ended";
  if (status === "playing") return (
    <section aria-label="Готовность комнаты" className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-content-muted">
      <span className="inline-flex items-center gap-2 font-medium tabular-nums text-content">
        <Users aria-hidden="true" className="size-4 text-brand" />Готовы {readyCount} из {present.length}
      </span>
      {waiting.length > 0 && <span className="min-w-0 [overflow-wrap:anywhere]">Догружают видео · {waiting.map(member => member.username).join(", ")}</span>}
    </section>
  );
  return (
    <section aria-labelledby="room-lobby-title" className="surface space-y-4 p-4 @min-[480px]:px-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="min-w-0 flex-1 basis-64">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <h2 id="room-lobby-title" className="section-title">{beforeStart ? "Перед началом сеанса" : status === "ended" ? "Просмотр завершён" : "Готовность к продолжению"}</h2>
            <span className="inline-flex items-center gap-2 text-sm tabular-nums text-content-muted">
              <Users aria-hidden="true" className="size-4 text-brand" />{readyCount} / {present.length} готовы
            </span>
          </div>
          <div role="status" className="page-description mt-1 [overflow-wrap:anywhere]">
            {localStatus === "blocked" ? <p>Нажмите «Подготовить мой плеер», чтобы разрешить воспроизведение.</p>
              : preparation && ["checking", "queued", "converting", "finalizing"].includes(preparation.phase) ? <p>Сервер готовит видео. Статус обновится автоматически.</p>
              : !present.length ? <p>Ждём подключения зрителей.</p>
              : !waitForEveryone ? <p>Можно начать просмотр, пока другие зрители загружают видео.</p>
              : waiting.length ? <p>Ждём готовности · {waiting.map(member => member.username).join(", ")}</p>
              : <p>Все подключённые зрители готовы.</p>}
            {!canControl && <p>Запуском и общей паузой управляет организатор.</p>}
          </div>
        </div>
        <div className="flex w-full flex-wrap gap-2 empty:hidden @min-[640px]:w-auto">
          {(localStatus === "blocked" || localStatus === "buffering") && <Button variant="outline" className="grow" onClick={onPrepare} disabled={!canPrepare}>
            <Play aria-hidden="true" className="size-4" />Подготовить мой плеер
          </Button>}
          {localStatus === "error" && <Button variant="outline" className="grow" onClick={onRetry}>Повторить загрузку</Button>}
          {canControl && <Button className="grow" onClick={onStart} disabled={!connected || pending || present.length === 0 || status === "buffering"}>
            <Play aria-hidden="true" className="size-4" />{status === "buffering" ? "Ожидаем готовности" : status === "ended" ? "Смотреть снова" : beforeStart ? "Начать сеанс" : "Продолжить для всех"}
          </Button>}
        </div>
      </div>
      <ul className="flex flex-wrap gap-x-8 gap-y-4 border-t border-divider pt-4 empty:hidden" aria-label="Готовность участников">
        {members.map(member => (
          <li key={member.id} className="flex min-w-0 flex-col gap-1">
            <span className="text-sm font-medium [overflow-wrap:anywhere]">
              {member.username}{member.id === userId ? " · вы" : ""}
              {member.id === ownerId && <span className="ml-2 inline-flex items-center gap-1 text-xs font-normal text-content-muted">
                <ShieldCheck aria-hidden="true" className="size-3.5" />Организатор
              </span>}
            </span>
            <span className={`inline-flex items-center gap-2 text-sm ${member.status === "ready" ? "text-success" : member.status === "error" ? "text-destructive" : member.status === "blocked" ? "text-warning" : "text-content-muted"}`}>
              {member.status === "ready" ? <CheckCircle2 aria-hidden="true" className="size-4 shrink-0" />
                : member.status === "blocked" || member.status === "error" ? <AlertCircle aria-hidden="true" className="size-4 shrink-0" />
                : member.status !== "away" ? <Loader2 aria-hidden="true" className="size-4 shrink-0 animate-spin" /> : null}
              {readinessLabels[member.status]}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
});
