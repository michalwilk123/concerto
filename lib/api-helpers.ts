import { and, eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { NextResponse } from "next/server";
import { db } from "@/db";
import { groupMember, meeting, meetingParticipant, meetingSession } from "@/db/schema";
import type { Role } from "@/types/room";
import { addParticipant, createMeeting, roleToPreset } from "./realtimekit";
import {
  createEmptyRoom,
  type Room,
  roomRestoreLocks,
  rooms,
  rtkCreationLocks,
} from "./room-store";
import { evaluateMeetingGates, type MeetingGateActor } from "./services/meeting-gates";
import type { JoinMeetingPolicy } from "./services/meeting-room-service";

/**
 * Get a room by meeting ID, restoring it from the DB if not in memory.
 * Returns a 404 NextResponse if the meeting doesn't exist in the DB either.
 */
export async function getOrRestoreRoom(meetingId: string): Promise<Room | NextResponse> {
  const room = rooms.get(meetingId);
  if (room) {
    console.log(
      `[getOrRestoreRoom] Found room ${meetingId} in memory (rtkMeetingId=${room.rtkMeetingId})`,
    );
    return room;
  }

  // Not in memory — serialize restore to prevent duplicate Room objects
  let pending = roomRestoreLocks.get(meetingId);
  if (!pending) {
    pending = (async () => {
      // Re-check: another request may have restored it while we were waiting
      const existing = rooms.get(meetingId);
      if (existing) {
        console.log(
          `[getOrRestoreRoom] Room ${meetingId} restored by concurrent request (rtkMeetingId=${existing.rtkMeetingId})`,
        );
        return existing;
      }

      const [meetingRow] = await db
        .select()
        .from(meeting)
        .where(eq(meeting.id, meetingId))
        .limit(1);

      if (!meetingRow) {
        return NextResponse.json({ error: "Room not found" }, { status: 404 });
      }

      // Re-check after DB await — another request may have won the race
      const existingAfterDb = rooms.get(meetingId);
      if (existingAfterDb) {
        console.log(
          `[getOrRestoreRoom] Room ${meetingId} restored by concurrent request after DB query (rtkMeetingId=${existingAfterDb.rtkMeetingId})`,
        );
        return existingAfterDb;
      }

      const restoredRoom = createEmptyRoom(meetingRow.groupId, meetingRow.rtkMeetingId);
      rooms.set(meetingId, restoredRoom);
      console.log(
        `[getOrRestoreRoom] Restored room ${meetingId} from DB (rtkMeetingId=${meetingRow.rtkMeetingId})`,
      );
      return restoredRoom;
    })();
    roomRestoreLocks.set(meetingId, pending);
    pending.finally(() => roomRestoreLocks.delete(meetingId));
  } else {
    console.log(`[getOrRestoreRoom] Waiting for concurrent restore of room ${meetingId}`);
  }

  return pending;
}

/**
 * Determine the role of a user in a group. Returns "teacher" for admins and group teachers.
 */
export async function determineRole(
  groupId: string,
  userId: string,
  userRole?: string | null,
): Promise<Role> {
  if (userRole === "admin") return "teacher";

  const [member] = await db
    .select()
    .from(groupMember)
    .where(and(eq(groupMember.groupId, groupId), eq(groupMember.userId, userId)))
    .limit(1);

  if (member?.role === "teacher") return "teacher";
  return "student";
}

/**
 * Build the MeetingGateActor input for `evaluateMeetingGates`/`MeetingRoomService.joinMeeting`
 * from what we already know about a signed-in user: their derived role (see `determineRole`,
 * which already folds in "global admin OR group teacher"), whether they belong to the group,
 * and whether they're explicitly assigned to this meeting (meeting_participant row).
 */
export async function buildMeetingGateActor(params: {
  groupId: string;
  meetingId: string;
  userId: string;
  role: Role;
}): Promise<MeetingGateActor> {
  const { groupId, meetingId, userId, role } = params;

  if (role === "teacher") {
    // Teachers/admins bypass every gate — no need to look anything else up.
    return { kind: "user", isGroupMember: true, isAssigned: true, isTeacher: true };
  }

  const [member] = await db
    .select({ id: groupMember.id })
    .from(groupMember)
    .where(and(eq(groupMember.groupId, groupId), eq(groupMember.userId, userId)))
    .limit(1);

  const [assignment] = await db
    .select({ id: meetingParticipant.id })
    .from(meetingParticipant)
    .where(and(eq(meetingParticipant.meetingId, meetingId), eq(meetingParticipant.userId, userId)))
    .limit(1);

  return {
    kind: "user",
    isGroupMember: Boolean(member),
    isAssigned: Boolean(assignment),
    isTeacher: false,
  };
}

/**
 * Enforces the 'assigned' access policy on a meeting's sub-resources (chat,
 * files, etc). Callers must already have verified plain group membership
 * (e.g. via `requireGroupMember`) — this only adds the extra "must also be
 * assigned to this specific meeting" check for `accessPolicy === 'assigned'`,
 * mirroring the join routes' gate (teachers/admins always bypass).
 *
 * Returns a 403 NextResponse when access should be denied, or `null` when
 * the caller may proceed.
 */
export async function requireMeetingAssignedAccess(params: {
  meetingId: string;
  groupId: string;
  accessPolicy: string;
  userId: string;
  userRole?: string | null;
}): Promise<NextResponse | null> {
  const { meetingId, groupId, accessPolicy, userId, userRole } = params;
  if (accessPolicy !== "assigned") return null;

  const role = await determineRole(groupId, userId, userRole);
  if (role === "teacher") return null;

  const [assignment] = await db
    .select({ id: meetingParticipant.id })
    .from(meetingParticipant)
    .where(and(eq(meetingParticipant.meetingId, meetingId), eq(meetingParticipant.userId, userId)))
    .limit(1);

  if (!assignment) {
    return NextResponse.json(
      { error: "You have not been assigned to this meeting." },
      { status: 403 },
    );
  }
  return null;
}

/**
 * Lazily create RTK meeting session for a Room if not yet created.
 * Uses a per-meeting lock to avoid duplicate RTK meetings on concurrent joins.
 */
export async function ensureRealtimeKitMeeting(
  meetingId: string,
  logPrefix: "room/join" | "room/guest-join" = "room/join",
): Promise<Room> {
  if (!rooms.has(meetingId)) {
    throw new Error("Room not found in memory");
  }

  const currentRoom = rooms.get(meetingId)!;
  if (currentRoom.rtkMeetingId) return currentRoom;

  let pending = rtkCreationLocks.get(meetingId);
  if (!pending) {
    console.log(`[${logPrefix}] Creating RTK meeting for meetingId=${meetingId}`);
    pending = (async () => {
      const rtkId = await createMeeting();
      const canonicalRoom = rooms.get(meetingId);
      if (!canonicalRoom) throw new Error("Room disappeared during RTK creation");
      canonicalRoom.rtkMeetingId = rtkId;
      await db
        .insert(meetingSession)
        .values({ id: rtkId, meetingId })
        .catch((err) => {
          console.error(`[${logPrefix}] Failed to persist meeting session:`, err);
        });
      await db
        .update(meeting)
        .set({ rtkMeetingId: rtkId })
        .where(eq(meeting.id, meetingId))
        .catch((err) => {
          console.error(`[${logPrefix}] Failed to update meeting rtkMeetingId:`, err);
        });
      console.log(
        `[${logPrefix}] Lazily created RTK meeting: rtkMeetingId=${rtkId} for meetingId=${meetingId}`,
      );
      return rtkId;
    })();
    rtkCreationLocks.set(meetingId, pending);
    pending.finally(() => rtkCreationLocks.delete(meetingId));
  } else {
    console.log(`[${logPrefix}] Reusing concurrent RTK creation lock for meetingId=${meetingId}`);
  }

  await pending;

  const roomAfter = rooms.get(meetingId);
  if (!roomAfter || !roomAfter.rtkMeetingId) {
    throw new Error("Failed to create meeting");
  }

  return roomAfter;
}

/**
 * Creates the RTK meeting only when it's actually needed for this join
 * attempt's outcome, instead of unconditionally before the gate is known.
 *
 * A rejected/waiting joiner (access_denied, waiting_for_start,
 * waiting_for_host) must NOT spin up an RTK meeting — pre-evaluates the same
 * pure gate `joinMeeting()` will check moments later (same `now`, so the
 * result is guaranteed consistent) and only calls `ensureRealtimeKitMeeting`
 * when the outcome is an actual admission ("allowed"), or a
 * waiting_for_approval enqueue — the RTK meeting must already exist for that
 * case too, since a teacher approving later (`/api/room/waiting/approve`)
 * requires `room.rtkMeetingId` to be set.
 *
 * Callers should pass this same `now` into the subsequent `joinMeeting()`
 * call so the two gate evaluations can never disagree.
 */
export async function ensureRealtimeKitMeetingForGate(params: {
  meetingId: string;
  room: Room;
  policy: JoinMeetingPolicy;
  actor: MeetingGateActor;
  now: Date;
  logPrefix?: "room/join" | "room/guest-join";
}): Promise<Room> {
  const { meetingId, room, policy, actor, now, logPrefix } = params;

  const gate = evaluateMeetingGates({
    meeting: policy,
    actor,
    hostPresent: room.connectedTeachers.size > 0,
    now,
  });

  const needsRtk = gate.allowed || (!gate.allowed && gate.reason === "waiting_for_approval");
  if (!needsRtk) return room;

  return ensureRealtimeKitMeeting(meetingId, logPrefix);
}

/**
 * Create a RealtimeKit participant and store the participant mapping.
 * Also tracks teachers in room.connectedTeachers.
 */
export async function createRealtimeKitParticipant(params: {
  room: Room;
  rtkMeetingId: string;
  participantName: string;
  role: Role;
}): Promise<{ token: string; participantId: string }> {
  const { room, rtkMeetingId, participantName, role } = params;
  const preset = roleToPreset(role);
  const customParticipantId = nanoid();
  const { id, token } = await addParticipant(
    rtkMeetingId,
    participantName,
    preset,
    customParticipantId,
  );
  room.participants.set(participantName, { rtkId: id, customParticipantId, role });
  if (role === "teacher") {
    room.connectedTeachers.add(participantName);
  }
  return { token, participantId: id };
}
