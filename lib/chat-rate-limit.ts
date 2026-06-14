// In-process chat send rate limiter. Replaces a per-send DB query for the
// sender's last message. Valid because the app runs as a single Node process
// (custom server.mjs); a restart resets the map, which for a 600 ms window is
// inconsequential.
export const MIN_MESSAGE_INTERVAL_MS = 600;

const lastSentAt = new Map<string, number>(); // `${senderId}:${meetingId}` -> epoch ms
const PRUNE_THRESHOLD = 10_000;

export function isChatRateLimited(
  senderId: string,
  meetingId: string,
  intervalMs: number,
  now = Date.now(),
): boolean {
  const last = lastSentAt.get(`${senderId}:${meetingId}`);
  return last !== undefined && now - last < intervalMs;
}

export function recordChatMessage(senderId: string, meetingId: string, now = Date.now()): void {
  if (lastSentAt.size > PRUNE_THRESHOLD) {
    for (const [key, sentAt] of lastSentAt) {
      if (now - sentAt > 60_000) lastSentAt.delete(key);
    }
  }
  lastSentAt.set(`${senderId}:${meetingId}`, now);
}
