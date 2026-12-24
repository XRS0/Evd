import type { RoomMessage } from "./watchRoom";

export type ChatReadCursor = { id: string; at: number; atIds: string[] };

export function cursorAtMessage(messages: RoomMessage[], index: number): ChatReadCursor {
  const message = messages[index];
  if (!message) return { id: "", at: 0, atIds: [] };
  return { id: message.id, at: message.createdAt, atIds: messages.slice(0, index + 1).filter(item => item.createdAt === message.createdAt).map(item => item.id) };
}

export function messagesAfterCursor(messages: RoomMessage[], cursor: ChatReadCursor): RoomMessage[] {
  const index = messages.findIndex(message => message.id === cursor.id);
  if (index >= 0) return messages.slice(index + 1);
  // The server trims old chat history. Equal timestamps still need distinct IDs.
  return messages.filter(message => message.createdAt > cursor.at || (message.createdAt === cursor.at && !cursor.atIds.includes(message.id)));
}
