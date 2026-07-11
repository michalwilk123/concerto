import type { Role } from "@/types/room";

export interface Room {
  groupId: string;
  rtkMeetingId: string | null;
  // Cached copy of the meeting row's scheduling fields — populated at room
  // create/restore time (see createEmptyRoom + lib/api-helpers.ts's
  // getOrRestoreRoom) and kept in sync by app/api/meetings/[id]/route.ts's
  // PATCH whenever the schedule changes. Exists so the hot status-poll paths
  // (app/api/room/status, app/api/mobile/.../status) and the RTK webhook
  // don't have to re-SELECT these two columns from the DB on every tick —
  // see lib/api-helpers.ts's `evaluateMeetingSchedulingGate` helper and the
  // webhook's participantLeft handler.
  scheduledStart: Date | null;
  scheduledDurationMinutes: number | null;
  // opaque customParticipantId -> participant metadata
  participants: Map<string, { rtkId: string; participantName: string; role: Role }>;
  // opaque IDs of teachers currently connected (confirmed by webhook)
  connectedTeachers: Set<string>;
  // grace period timer when all teachers leave (ad-hoc, or scheduled-meeting overtime)
  allTeachersLeftTimer?: ReturnType<typeof setTimeout>;
  // scheduled-meeting window-end timer: fires at scheduledStart+duration, ends
  // the room if no teacher is connected at that point (students-only case).
  windowEndTimer?: ReturnType<typeof setTimeout>;
  // True only while MeetingRoomService's private teardown is synchronously
  // committing (final re-check through room deletion) — guards concurrent
  // joins from racing an in-flight teardown. Never true otherwise, including
  // during the allTeachersLeftTimer countdown itself (see meeting-gates.ts's
  // doc comment on `roomEnding` / the "grace-period joins" behavior).
  ending?: boolean;
  // waiting room queue: opaque per-join ID -> metadata
  waitingRoom: Map<
    string,
    { participantId: string; participantName: string; joinedAt: number; userId?: string }
  >;
  // approved but not yet picked up by polling: opaque per-join ID -> join data
  approvedTokens: Map<string, { token: string; role: Role; groupId: string; userId?: string }>;
  // rejected opaque per-join IDs (for current session)
  rejectedParticipants: Set<string>;
}

/**
 * Determines whether the caller polling `/api/room/status` may claim a given
 * `approvedTokens` entry (see app/api/room/status/route.ts's approved
 * branch) — owner decision D-A / codex56_access.md finding 4: without this,
 * whoever polls the status endpoint first with the right `participantId`
 * receives the approved RTK token + participantToken, even if it isn't the
 * browser the approval was actually issued to.
 *
 * `participantId` itself is already a high-entropy, server-minted nanoid()
 * (see room/join, room/guest-join) unknown to anyone but the browser that
 * joined, so simply requiring it to poll already closes most of the original
 * "guessable display name" hole. This adds the remaining binding for the
 * signed-in case: an approval recorded against a specific `userId` (set at
 * approve time from the waiting entry's `userId`, itself set at join time
 * from the session) may only be claimed by that same session — never by a
 * different signed-in user, and never by a sessionless request. An approval
 * with no bound `userId` (a guest's) is the mirror image: only a sessionless
 * (guest) request may claim it, never a signed-in user.
 *
 * Pure and side-effect free on purpose, so it's unit-testable without a real
 * Next.js request/session (see room-store.test.ts) — the route wires this to
 * the real `getSessionOrNull()` result and logs a rejection via
 * `captureError`'s `approval.token_claim_mismatch` event.
 */
export function canClaimApprovedToken(
  approvedData: { userId?: string },
  requesterUserId: string | null,
): boolean {
  if (approvedData.userId) return requesterUserId === approvedData.userId;
  return requesterUserId === null;
}

export function createEmptyRoom(
  groupId: string,
  rtkMeetingId: string | null = null,
  scheduledStart: Date | null = null,
  scheduledDurationMinutes: number | null = null,
): Room {
  return {
    groupId,
    rtkMeetingId,
    scheduledStart,
    scheduledDurationMinutes,
    participants: new Map(),
    connectedTeachers: new Set(),
    waitingRoom: new Map(),
    approvedTokens: new Map(),
    rejectedParticipants: new Set(),
  };
}

// Use globalThis to survive Next.js dev hot-reloads
const globalRooms = globalThis as unknown as {
  __rooms?: Map<string, Room>;
  __rtkCreationLocks?: Map<string, Promise<string>>;
  __roomRestoreLocks?: Map<string, Promise<Room | import("next/server").NextResponse>>;
};
if (!globalRooms.__rooms) {
  globalRooms.__rooms = new Map<string, Room>();
}
if (!globalRooms.__rtkCreationLocks) {
  globalRooms.__rtkCreationLocks = new Map<string, Promise<string>>();
}
if (!globalRooms.__roomRestoreLocks) {
  globalRooms.__roomRestoreLocks = new Map<
    string,
    Promise<Room | import("next/server").NextResponse>
  >();
}

export const rooms = globalRooms.__rooms;
// Per-meeting locks to prevent duplicate RTK meeting creation on concurrent joins
export const rtkCreationLocks = globalRooms.__rtkCreationLocks;
// Per-meeting locks to prevent duplicate Room object creation on concurrent restores
export const roomRestoreLocks = globalRooms.__roomRestoreLocks;
