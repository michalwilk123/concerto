import { eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { type NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { meeting } from "@/db/schema";
import {
  buildMeetingGateActor,
  buildRoomTeardownOps,
  createRealtimeKitParticipant,
  determineRole,
  ensureRealtimeKitMeetingForGate,
  getOrRestoreRoom,
  requireMeetingAssignedAccess,
} from "@/lib/api-helpers";
import { requireAuth, requireGroupMember } from "@/lib/auth-helpers";
import { createParticipantToken } from "@/lib/participant-token.mjs";
import { rooms } from "@/lib/room-store";
import type { AccessPolicy } from "@/lib/services/meeting-gates";
import { meetingRoomService } from "@/lib/services/meeting-room";

export async function POST(request: NextRequest) {
  const body = await request.json();
  const { meetingId, participantName } = body;
  const participantId = nanoid();

  if (!meetingId || !participantName) {
    return NextResponse.json(
      { error: "Meeting ID and participant name required" },
      { status: 400 },
    );
  }

  const roomOrError = await getOrRestoreRoom(meetingId);
  if (roomOrError instanceof NextResponse) return roomOrError;
  const room = roomOrError;

  const [meetingRow] = await db.select().from(meeting).where(eq(meeting.id, meetingId)).limit(1);
  if (!meetingRow) {
    return NextResponse.json({ error: "Meeting not found" }, { status: 404 });
  }

  // Access policy gate: 'link' allows any signed-in user; 'signed_in' and
  // 'assigned' both require group membership at minimum.
  const authResult =
    meetingRow.accessPolicy === "link"
      ? await requireAuth()
      : await requireGroupMember(room.groupId);
  if (authResult.error) return authResult.error;
  const session = authResult.session!;

  // Derive role from group membership
  const role = await determineRole(room.groupId, session.user.id, session.user.role);

  // 'assigned' additionally requires an explicit meeting_participant row, unless the
  // user is a teacher/admin.
  const assignedError = await requireMeetingAssignedAccess({
    meetingId,
    groupId: room.groupId,
    accessPolicy: meetingRow.accessPolicy,
    userId: session.user.id,
    userRole: session.user.role,
  });
  if (assignedError) return assignedError;

  let currentRoom = rooms.get(meetingId) ?? room;

  const actor = await buildMeetingGateActor({
    groupId: currentRoom.groupId,
    meetingId,
    userId: session.user.id,
    role,
  });
  const policy = {
    accessPolicy: meetingRow.accessPolicy as AccessPolicy,
    requiresApproval: meetingRow.requiresApproval,
    scheduledStart: meetingRow.scheduledStart,
    scheduledDurationMinutes: meetingRow.scheduledDurationMinutes,
  };
  const now = new Date();

  // Only spin up the RTK meeting if this join attempt will actually be
  // admitted (or enqueued into the approval waiting room, which needs the
  // RTK meeting to already exist for the later approve step) — a joiner who
  // gets waiting_for_start/waiting_for_host/access_denied must not create one.
  try {
    currentRoom = await ensureRealtimeKitMeetingForGate({
      meetingId,
      room: currentRoom,
      policy,
      actor,
      now,
      logPrefix: "room/join",
    });
  } catch (err) {
    console.error("Failed to create RTK meeting:", err);
    return NextResponse.json(
      { error: "Failed to create meeting. Check RealtimeKit configuration." },
      { status: 502 },
    );
  }

  try {
    const joinResult = await meetingRoomService.joinMeeting({
      meetingId,
      room: currentRoom,
      participantName,
      participantId,
      meeting: policy,
      actor,
      userId: session.user.id,
      now,
      createParticipant: async () => {
        console.log(
          `[room/join] Adding participant ${participantName} to rtkMeetingId=${currentRoom.rtkMeetingId} (meetingId=${meetingId})`,
        );
        const { token } = await createRealtimeKitParticipant({
          room: currentRoom,
          rtkMeetingId: currentRoom.rtkMeetingId!,
          participantName,
          participantId,
          role,
        });
        return { token };
      },
      ...buildRoomTeardownOps(currentRoom),
    });

    if (joinResult.status === "waiting_for_host" || joinResult.status === "waiting_for_approval") {
      console.log(
        `[room/join] ${participantName} status=${joinResult.status} in meeting ${meetingId}`,
      );
      return NextResponse.json({ status: joinResult.status, participantId });
    }

    if (joinResult.status === "waiting_for_start") {
      console.log(
        `[room/join] ${participantName} status=${joinResult.status} in meeting ${meetingId}`,
      );
      return NextResponse.json({
        status: joinResult.status,
        scheduledStart: joinResult.scheduledStart.toISOString(),
        opensAt: joinResult.opensAt.toISOString(),
        participantId,
      });
    }

    if (joinResult.status === "meeting_ended") {
      console.log(
        `[room/join] ${participantName} status=${joinResult.status} in meeting ${meetingId}`,
      );
      // 200 + status, matching the waiting_for_*/host_present pattern instead
      // of a special-cased HTTP error — see F6: callers branch on `status`
      // for every join outcome uniformly.
      return NextResponse.json({ status: joinResult.status, participantId });
    }

    if (joinResult.status === "access_denied") {
      return NextResponse.json(
        { error: "You do not have access to this meeting." },
        { status: 403 },
      );
    }

    console.log(`Participant ${participantName} joined meeting: ${meetingId} as ${role}`);

    const participantToken = createParticipantToken({
      meetingId,
      participantId,
      participantName,
      role,
      isGuest: false,
      userId: session.user.id,
    });

    return NextResponse.json({
      status: "joined",
      token: joinResult.token,
      role,
      groupId: currentRoom.groupId,
      participantToken,
      participantId,
    });
  } catch (err) {
    console.error("Failed to join meeting:", err);
    return NextResponse.json(
      { error: "Failed to join meeting. Check RealtimeKit configuration." },
      { status: 502 },
    );
  }
}
