import { memo, useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type RefObject } from "react";
import { ArrowDown, Loader2, MessageCircle, Send } from "lucide-react";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { cursorAtMessage, messagesAfterCursor, type ChatReadCursor } from "../lib/chatReadState";
import type { RoomMessage } from "../lib/watchRoom";

interface RoomChatProps {
  roomId: string;
  userId?: string;
  messages: RoomMessage[];
  visible: boolean;
  connected: boolean;
  draft: RefObject<string>;
  onSend: (text: string) => Promise<boolean>;
  onUnreadChange: (count: number) => void;
}

const messageTime = new Intl.DateTimeFormat([], { hour: "2-digit", minute: "2-digit" });

// Snapshots recreate message objects. Primitive props let unchanged rows survive a refresh.
const MessageRow = memo(function MessageRow({ id, username, text, createdAt, mine, marked }: RoomMessage & { mine: boolean; marked: boolean }) {
  const date = new Date(createdAt);
  return (
    <div data-message-id={id} className={`flex max-w-[92%] shrink-0 flex-col gap-1 ${mine ? "self-end items-end" : "self-start items-start"}`}>
      {marked && <p className="mb-2 w-full border-b border-brand/30 pb-2 text-xs font-semibold text-brand">Новые сообщения</p>}
      <div className="flex max-w-full flex-wrap items-center gap-x-2 gap-y-1 text-xs text-content-muted">
        <span className="min-w-0 font-semibold [overflow-wrap:anywhere]">{mine ? "Вы" : username}</span>
        <time className="tabular-nums" dateTime={date.toISOString()}>{messageTime.format(date)}</time>
      </div>
      <p className={`max-w-full whitespace-pre-wrap rounded-xl px-3 py-2 text-sm leading-relaxed [overflow-wrap:anywhere] ${mine ? "rounded-tr-sm bg-primary text-primary-foreground" : "rounded-tl-sm bg-panel-hover text-content"}`}>{text}</p>
    </div>
  );
});

// Keep typing local to this form. The room holds the draft across reconnects.
const ChatComposer = memo(function ChatComposer({ draft, connected, onSend }: Pick<RoomChatProps, "draft" | "connected" | "onSend">) {
  const [value, setValue] = useState(() => draft.current);
  const [sending, setSending] = useState(false);
  const changeDraft = (next: string) => {
    draft.current = next;
    setValue(next);
  };
  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const text = value.trim();
    if (!text || !connected || sending) return;
    setSending(true);
    try {
      if (await onSend(text) && draft.current.trim() === text) changeDraft("");
    } finally { setSending(false); }
  };
  return (
    <form onSubmit={onSubmit} className="shrink-0 border-t border-divider p-4">
      <label htmlFor="chat-message" className="sr-only">Сообщение в комнату</label>
      <div className="flex gap-2">
        <Input id="chat-message" autoComplete="off" className="flex-1" placeholder="Написать сообщение…" value={value} onChange={event => changeDraft(event.target.value)} maxLength={600} />
        <Button type="submit" size="icon" aria-label="Отправить сообщение" disabled={!value.trim() || sending || !connected}>
          {sending ? <Loader2 aria-hidden="true" className="size-4 animate-spin" /> : <Send aria-hidden="true" className="size-4" />}
        </Button>
      </div>
      <p className="mt-2 text-right text-xs tabular-nums text-content-muted">{value.length} / 600</p>
    </form>
  );
});

export const RoomChat = memo(function RoomChat({ roomId, userId, messages, visible, connected, draft, onSend, onUnreadChange }: RoomChatProps) {
  const storageKey = `evd-chat-read:${userId}:${roomId}`;
  const [cursor, setCursor] = useState<ChatReadCursor>(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(storageKey) || "null") as ChatReadCursor | null;
      if (saved && typeof saved.id === "string" && Number.isFinite(saved.at) && Array.isArray(saved.atIds) && saved.atIds.every(id => typeof id === "string")) return saved;
    } catch { /* A damaged or unavailable cursor must not block the chat. */ }
    // Existing room history is the subscription baseline, not a new-message alert.
    return cursorAtMessage(messages, messages.length - 1);
  });
  const [markerId, setMarkerId] = useState("");
  const [inViewport, setInViewport] = useState(false);
  const sectionRef = useRef<HTMLElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const atBottomRef = useRef(true);
  const wasVisibleRef = useRef(false);
  const markFrameRef = useRef<number | null>(null);
  const positionedRef = useRef(false);
  const afterCursor = useMemo(() => messagesAfterCursor(messages, cursor), [messages, cursor]);
  const unread = useMemo(() => afterCursor.filter(message => message.userId !== userId), [afterCursor, userId]);
  const rows = useMemo(() => messages.map(message => (
    <MessageRow key={message.id} {...message} mine={message.userId === userId} marked={message.id === markerId} />
  )), [messages, userId, markerId]);
  const unreadRef = useRef(unread);
  unreadRef.current = unread;

  useEffect(() => {
    try { sessionStorage.setItem(storageKey, JSON.stringify(cursor)); } catch { /* Reading still works without storage. */ }
  }, [storageKey, cursor]);
  useEffect(() => { onUnreadChange(unread.length); }, [unread.length, onUnreadChange]);

  const markVisible = useCallback(() => {
    const container = scrollRef.current;
    if (!afterCursor.length || !container || !visible || !inViewport || document.hidden || !positionedRef.current) return;
    const bounds = container.getBoundingClientRect();
    const top = Math.max(0, bounds.top);
    const bottom = Math.min(window.innerHeight, bounds.bottom);
    if (bottom <= top) return;
    let lastVisibleId = "";
    // The newest row is usually visible. Stop at the first visible message
    // instead of measuring the whole history on each scroll or arrival.
    for (let row = container.lastElementChild; row; row = row.previousElementSibling) {
      const rect = row.getBoundingClientRect();
      if (rect.bottom <= top) break;
      if (Math.min(bottom, rect.bottom) - Math.max(top, rect.top) >= Math.min(40, rect.height / 2)) {
        lastVisibleId = row.getAttribute("data-message-id") || "";
        break;
      }
    }
    if (!lastVisibleId || !afterCursor.some(message => message.id === lastVisibleId)) return;
    const index = messages.findIndex(message => message.id === lastVisibleId);
    setCursor(cursorAtMessage(messages, index));
  }, [afterCursor, messages, visible, inViewport]);
  const markVisibleRef = useRef(markVisible);
  markVisibleRef.current = markVisible;
  const scheduleRead = useCallback(() => {
    if (markFrameRef.current !== null) cancelAnimationFrame(markFrameRef.current);
    markFrameRef.current = requestAnimationFrame(() => { markFrameRef.current = null; markVisibleRef.current(); });
  }, []);

  useEffect(() => {
    const section = sectionRef.current;
    if (!section) return;
    const observer = new IntersectionObserver(entries => setInViewport(entries.some(entry => entry.isIntersecting)), { threshold: 0.05 });
    observer.observe(section);
    const onDocumentVisible = () => { if (!document.hidden) scheduleRead(); };
    document.addEventListener("visibilitychange", onDocumentVisible);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", onDocumentVisible);
      if (markFrameRef.current !== null) cancelAnimationFrame(markFrameRef.current);
    };
  }, [scheduleRead]);
  useEffect(() => { if (visible && inViewport) scheduleRead(); }, [visible, inViewport, messages, scheduleRead]);

  const revealUnread = useCallback(() => {
    const first = unreadRef.current[0];
    const container = scrollRef.current;
    if (!container || !first) return;
    setMarkerId(first.id);
    const row = [...container.querySelectorAll<HTMLElement>("[data-message-id]")].find(element => element.dataset.messageId === first.id);
    if (row) container.scrollTop += row.getBoundingClientRect().top - container.getBoundingClientRect().top - 32;
    sectionRef.current?.scrollIntoView({ block: "nearest" });
    scheduleRead();
  }, [scheduleRead]);
  const revealRef = useRef(revealUnread);
  revealRef.current = revealUnread;

  useEffect(() => {
    const container = scrollRef.current;
    const returning = visible && !wasVisibleRef.current;
    wasVisibleRef.current = visible;
    if (!visible) { positionedRef.current = false; setMarkerId(""); return; }
    const frame = requestAnimationFrame(() => {
      if (returning && unreadRef.current.length) revealRef.current();
      else if (container && (atBottomRef.current || messages.at(-1)?.userId === userId)) container.scrollTop = container.scrollHeight;
      positionedRef.current = true;
      scheduleRead();
    });
    return () => cancelAnimationFrame(frame);
  }, [visible, messages.at(-1)?.id, userId, scheduleRead]);

  return (
    <section ref={sectionRef} id="room-chat" aria-labelledby="room-chat-heading"
      className="surface col-span-12 flex h-[clamp(20rem,56dvh,28rem)] min-w-0 flex-col overflow-hidden @min-[880px]:col-span-5 @min-[880px]:h-0 @min-[880px]:min-h-full">
      <h2 id="room-chat-heading" className="section-title flex shrink-0 items-center gap-2 border-b border-divider p-4 @min-[480px]:px-6">
        <MessageCircle aria-hidden="true" className="size-5 text-brand" />Чат комнаты
        {unread.length > 0 && <span className="ml-auto rounded-full bg-nav-active px-2 py-1 text-xs tabular-nums text-nav-ink" aria-label={`Непрочитанных сообщений: ${unread.length}`}>{unread.length}</span>}
      </h2>
      <div ref={scrollRef} role="log" aria-label="Сообщения комнаты" aria-live="polite"
        onScroll={event => { const element = event.currentTarget; atBottomRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48; scheduleRead(); }}
        className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
        {!messages.length && <p className="page-description m-auto max-w-56 text-center">Здесь можно обсудить фильм. Напишите первым.</p>}
        {rows}
      </div>
      {unread.length > 0 && visible && <button type="button" onClick={revealUnread} className="flex min-h-11 shrink-0 items-center justify-center gap-2 border-t border-divider bg-nav-active px-4 text-sm font-medium text-nav-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
        <ArrowDown aria-hidden="true" className="size-4" />К непрочитанным · {unread.length}
      </button>}
      <ChatComposer draft={draft} connected={connected} onSend={onSend} />
    </section>
  );
});
