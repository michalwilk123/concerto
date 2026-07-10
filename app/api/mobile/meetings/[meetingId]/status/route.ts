import { eq } from "drizzle-orm";
import { type NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { meeting } from "@/db/schema";
import { getOrRestoreRoom } from "@/lib/api-helpers";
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

  // Scheduled-start gate: a cheap read of the meeting row's entryPolicy/
  // scheduledStart. Lets clients poll this lightweight endpoint instead of
  // re-hitting the full join flow every tick while waiting for the start time.
  const [meetingRow] = await db
    .select({ entryPolicy: meeting.entryPolicy, scheduledStart: meeting.scheduledStart })
    .from(meeting)
    .where(eq(meeting.id, meetingId))
    .limit(1);
  if (
    meetingRow?.entryPolicy === "at_start" &&
    meetingRow.scheduledStart &&
    Date.now() < meetingRow.scheduledStart.getTime()
  ) {
    return NextResponse.json({
      status: "waiting_for_start",
      scheduledStart: meetingRow.scheduledStart.toISOString(),
    });
  }

  // Not in waiting room — check if host is present
  if (currentRoom.connectedTeachers.size > 0) {
    return NextResponse.json({ status: "host_present" });
  }

  return NextResponse.json({ status: "waiting_for_host" });
}
