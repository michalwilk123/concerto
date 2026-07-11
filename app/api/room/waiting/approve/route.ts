import { type NextRequest, NextResponse } from "next/server";
import {
  createRealtimeKitParticipant,
  evaluateMeetingSchedulingGate,
  getOrRestoreRoom,
} from "@/lib/api-helpers";
import { requireGroupTeacher } from "@/lib/auth-helpers";
import { rooms } from "@/lib/room-store";
import { meetingRoomService } from "@/lib/services/meeting-room";

export async function POST(request: NextRequest) {
  const body = await request.json();
  const { meetingId, participantId } = body;

  if (!meetingId || !participantId) {
    return NextResponse.json({ error: "meetingId and participantId required" }, { status: 400 });
  }

  const roomOrError = await getOrRestoreRoom(meetingId);
  if (roomOrError instanceof NextResponse) return roomOrError;

  const currentRoom = rooms.get(meetingId) ?? roomOrError;

  const { error } = await requireGroupTeacher(currentRoom.groupId);
  if (error) return error;

  if (!currentRoom.rtkMeetingId) {
    return NextResponse.json({ error: "No active RTK session" }, { status: 400 });
  }

  const waitingEntry = currentRoom.waitingRoom.get(participantId);
  const participantName = waitingEntry?.participantName;
  if (!participantName) {
    return NextResponse.json({ error: "Participant not in waiting room" }, { status: 404 });
  }

  // Re-evaluate gates before actually approving: the meeting may have ended
  // (scheduled window passed, no teacher connected) in the time between the
  // student joining the waiting room and this teacher clicking approve.
  //
  // The actor whose gates matter here is the WAITING PARTICIPANT, not the
  // teacher approving them — but the waiting-room entry doesn't retain
  // enough identity (isGroupMember/isAssigned) to cheaply build a real
  // MeetingGateActor for them, so this keeps the pre-existing synthetic
  // "assume a signed-in, assigned member" actor. That's safe because the
  // only gate this call site can actually trip is `meeting_ended` (pure
  // scheduled-timing), which never depends on isGroupMember/isAssigned.
  const gate = await evaluateMeetingSchedulingGate({
    meetingId,
    room: currentRoom,
    actor: { kind: "user", isGroupMember: true, isAssigned: true, isTeacher: false },
    now: new Date(),
  });
  if (gate && !gate.allowed && gate.reason === "meeting_ended") {
    currentRoom.waitingRoom.delete(participantId);
    // 200 + status, matching the join routes' waiting_for_*/meeting_ended
    // contract (see F6) instead of a plain-410 error — lets the caller
    // (roomApi.approveParticipant) branch on `status` like any other outcome.
    return NextResponse.json({ status: "meeting_ended" });
  }

  try {
    const result = await meetingRoomService.approveWaitingParticipant({
      room: currentRoom,
      participantName,
      participantId,
      role: "student",
      createParticipant: async () => {
        const { token } = await createRealtimeKitParticipant({
          room: currentRoom,
          rtkMeetingId: currentRoom.rtkMeetingId!,
          participantName,
          participantId,
          role: "student",
        });
        return { token };
      },
    });

    if (result.status === "not_in_waiting_room") {
      return NextResponse.json({ error: "Participant not in waiting room" }, { status: 404 });
    }

    currentRoom.approvedTokens.set(participantId, {
      token: result.token,
      role: result.role,
      groupId: currentRoom.groupId,
      userId: waitingEntry?.userId,
    });

    console.log(`[waiting/approve] Approved ${participantName} for meeting ${meetingId}`);
    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("[waiting/approve] Failed to create RTK participant:", err);
    return NextResponse.json({ error: "Failed to approve participant" }, { status: 500 });
  }
}
