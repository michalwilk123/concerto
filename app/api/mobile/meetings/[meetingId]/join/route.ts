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
import { rooms } from "@/lib/room-store";
import type { AccessPolicy } from "@/lib/services/meeting-gates";
import { meetingRoomService } from "@/lib/services/meeting-room";
import { getSessionFromRequest } from "../../../auth";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ meetingId: string }> },
) {
  const { meetingId } = await params;
  const body = await request.json();
  const { participantName } = body;
  const participantId = nanoid();

  if (!participantName) {
    return NextResponse.json({ error: "participantName is required" }, { status: 400 });
  }

  const rawSession = await getSessionFromRequest(request);
  const { error: authError, session } = await requireAuth(rawSession);
  if (authError) return authError;

  const [meetingRow] = await db.select().from(meeting).where(eq(meeting.id, meetingId)).limit(1);
  if (!meetingRow) {
    return NextResponse.json({ error: "Meeting not found" }, { status: 404 });
  }

  // 'link' meetings allow any signed-in user; 'signed_in' and 'assigned' both
  // require group membership at minimum.
  if (meetingRow.accessPolicy !== "link") {
    const { error } = await requireGroupMember(meetingRow.groupId, session);
    if (error) return error;
  }

  const role = await determineRole(meetingRow.groupId, session.user.id, session.user.role);

  // 'assigned' additionally requires an explicit meeting_participant row, unless the
  // user is a teacher/admin.
  const assignedError = await requireMeetingAssignedAccess({
    meetingId,
    groupId: meetingRow.groupId,
    accessPolicy: meetingRow.accessPolicy,
    userId: session.user.id,
    userRole: session.user.role,
  });
  if (assignedError) return assignedError;

  const roomOrError = await getOrRestoreRoom(meetingId);
  if (roomOrError instanceof NextResponse) return roomOrError;

  let currentRoom = rooms.get(meetingId) ?? roomOrError;

  const actor = await buildMeetingGateActor({
    groupId: meetingRow.groupId,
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
  // admitted (or enqueued into the approval waiting room) — a joiner who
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
    console.error("[mobile/join] Failed to create RTK meeting:", err);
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
      return NextResponse.json({ status: joinResult.status, participantId });
    }

    if (joinResult.status === "waiting_for_start") {
      return NextResponse.json({
        status: joinResult.status,
        scheduledStart: joinResult.scheduledStart.toISOString(),
        opensAt: joinResult.opensAt.toISOString(),
        participantId,
      });
    }

    if (joinResult.status === "meeting_ended") {
      // 200 + status — see F6.
      return NextResponse.json({ status: joinResult.status, participantId });
    }

    if (joinResult.status === "access_denied") {
      return NextResponse.json(
        { error: "You do not have access to this meeting." },
        { status: 403 },
      );
    }

    return NextResponse.json({
      status: "joined",
      token: joinResult.token,
      role,
      groupId: currentRoom.groupId,
      participantId,
    });
  } catch (err) {
    console.error("[mobile/join] Failed to join meeting:", err);
    return NextResponse.json(
      { error: "Failed to join meeting. Check RealtimeKit configuration." },
      { status: 502 },
    );
  }
}
