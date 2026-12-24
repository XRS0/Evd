import type { RoomMember, RoomMessage, RoomSnapshot } from "./watchRoom";

function sameMembers(previous: RoomMember[], next: RoomMember[]) {
  return previous === next || (previous.length === next.length && previous.every((member, index) => {
    const incoming = next[index];
    return member.id === incoming.id && member.username === incoming.username && member.status === incoming.status
      && member.bufferedAheadSec === incoming.bufferedAheadSec && member.latencyMs === incoming.latencyMs;
  }));
}

function mergeMessages(previous: RoomMessage[], next: RoomMessage[]) {
  if (previous === next) return previous;
  const last = previous.at(-1);
  const incoming = next.at(-1);
  if (!incoming) return previous;
  if (!last) return next;
  if (last.createdAt > incoming.createdAt) return previous;

  // The server sends a rolling window of 200 messages. A delayed response may
  // have the same timestamp as the newest message but end earlier in the window.
  if (last.id !== incoming.id) {
    return previous.some(message => message.id === incoming.id) ? previous : next;
  }
  if (previous.length !== next.length) return next;
  return previous.every((message, index) => {
    const incoming = next[index];
    return message.id === incoming.id && message.userId === incoming.userId && message.username === incoming.username
      && message.text === incoming.text && message.createdAt === incoming.createdAt;
  }) ? previous : next;
}

export function mergeRoomSnapshot(previous: RoomSnapshot | null, next: RoomSnapshot, refreshPosition = false): RoomSnapshot {
  if (!previous) return next;
  if (previous.id !== next.id || previous === next) return previous;

  // Commands, policy and presence advance independently, and HTTP responses
  // can arrive after newer events from the same room.
  const playback = next.stateVersion > previous.stateVersion ? next : previous;
  const policy = next.controlVersion > previous.controlVersion ? next : previous;
  const presence = next.presenceVersion >= previous.presenceVersion ? next : previous;
  const members = sameMembers(previous.members, presence.members) ? previous.members : presence.members;
  const messages = mergeMessages(previous.messages, next.messages);
  const updatedAt = playback === next ? next.updatedAt : Math.max(previous.updatedAt, next.updatedAt);
  // A reconnect can advance the materialized position without a new command.
  const currentTime = refreshPosition && next.stateVersion === previous.stateVersion ? next.currentTime : playback.currentTime;

  if (playback === previous && policy === previous && presence.presenceVersion === previous.presenceVersion
    && members === previous.members && messages === previous.messages
    && updatedAt === previous.updatedAt && currentTime === previous.currentTime) return previous;

  return {
    ...playback, currentTime, updatedAt,
    controlMode: policy.controlMode, controlVersion: policy.controlVersion,
    presenceVersion: presence.presenceVersion, members, messages,
  };
}
