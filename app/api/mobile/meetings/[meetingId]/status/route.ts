import { type NextRequest, NextResponse } from "next/server";
import {
  buildMeetingGateActor,
  determineRoleAndMembership,
  evaluateMeetingSchedulingGate,
  getOrRestoreRoom,
} from "@/lib/api-helpers";
import { requireAuth } from "@/lib/auth-helpers";
import { rooms } from "@/lib/room-store";
import { getSessionFromRequest } from "../../../auth";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ meetingId: string }> },
) {
  const { meetingId } = await params;
  const body = await request.json();
  const { participantId } = body;

  if (!participantId) {
    return NextResponse.json({ error: "participantId is required" }, { status: 400 });
  }

  const rawSession = await getSessionFromRequest(request);
  const { error: authError, session } = await requireAuth(rawSession);
  if (authError) return authError;

  const roomOrError = await getOrRestoreRoom(meetingId);
  if (roomOrError instanceof NextResponse) return roomOrError;

  const currentRoom = rooms.get(meetingId) ?? roomOrError;

  // Rejected
  if (currentRoom.rejectedParticipants.has(participantId)) {
    return NextResponse.json({ status: "rejected" });
  }

  // Approved — consume token
  const approvedData = currentRoom.approvedTokens.get(participantId);
  if (approvedData) {
    if (!approvedData.userId || approvedData.userId !== session?.user.id) {
      return NextResponse.json({ error: "Not authorized for this approval" }, { status: 403 });
    }
    currentRoom.approvedTokens.delete(participantId);
    return NextResponse.json({
      status: "approved",
      token: approvedData.token,
      role: approvedData.role,
      groupId: approvedData.groupId,
    });
  }

  // Still in waiting room
  if (currentRoom.waitingRoom.has(participantId)) {
    return NextResponse.json({ status: "waiting_for_approval" });
  }

  // Scheduled-timing gate: evaluated through the same pure gate
  // `joinMeeting()` uses, reading scheduling off the room cache (see Room's
  // doc comment) instead of re-selecting it from the DB. Lets clients poll
  // this lightweight endpoint instead of re-hitting the full join flow every
  // tick while waiting for the start time (or after the meeting has ended).
  if (currentRoom.scheduledStart) {
    const { role, isGroupMember } = await determineRoleAndMembership(
      currentRoom.groupId,
      session.user.id,
      session.user.role,
    );
    const actor = await buildMeetingGateActor({
      groupId: currentRoom.groupId,
      meetingId,
      userId: session.user.id,
      role,
      precomputed: { isGroupMember },
    });

    const gate = await evaluateMeetingSchedulingGate({
      meetingId,
      room: currentRoom,
      actor,
      now: new Date(),
    });

    if (gate && !gate.allowed && gate.reason === "waiting_for_start") {
      return NextResponse.json({
        status: "waiting_for_start",
        scheduledStart: gate.scheduledStart.toISOString(),
        opensAt: gate.opensAt.toISOString(),
      });
    }
    if (gate && !gate.allowed && gate.reason === "meeting_ended") {
      return NextResponse.json({ status: "meeting_ended" });
    }
  }

  // Not in waiting room — check if host is present
  if (currentRoom.connectedTeachers.size > 0) {
    return NextResponse.json({ status: "host_present" });
  }

  return NextResponse.json({ status: "waiting_for_host" });
}
