import { eq } from "drizzle-orm";
import { type NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { meeting } from "@/db/schema";
import { getOrRestoreRoom } from "@/lib/api-helpers";
import { getSessionOrNull } from "@/lib/auth-helpers";
import { captureError } from "@/lib/observability";
import { createParticipantToken } from "@/lib/participant-token.mjs";
import { canClaimApprovedToken, rooms } from "@/lib/room-store";

export async function POST(request: NextRequest) {
  const body = await request.json();
  const { meetingId, participantId } = body;

  if (!meetingId || !participantId) {
    return NextResponse.json({ error: "meetingId and participantId required" }, { status: 400 });
  }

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
    const session = await getSessionOrNull();
    if (!canClaimApprovedToken(approvedData, session?.user.id ?? null)) {
      // Someone polled with the right participantId but the wrong identity —
      // either a different signed-in user, or a signed-in/sessionless
      // mismatch against who the approval was actually issued to. See
      // lib/room-store.ts's canClaimApprovedToken doc comment (owner
      // decision D-A / codex56_access.md finding 4).
      captureError({
        source: "route:room/status",
        event: "approval.token_claim_mismatch",
        severity: "warning",
        meetingId,
        userId: session?.user.id ?? null,
        context: { participantId },
      }).catch(() => {});
      return NextResponse.json({ error: "Not authorized for this approval" }, { status: 403 });
    }
    const participantName = currentRoom.participants.get(participantId)?.participantName;
    if (!participantName) return NextResponse.json({ error: "Participant not found" }, { status: 404 });
    currentRoom.approvedTokens.delete(participantId);

    // Approved-from-waiting-room participants never go through join/
    // guest-join (the routes that normally mint the signed in-meeting
    // participant token), so this is the only place that can hand them one.
    // Without it, approved guests can reach RTK but none of the in-meeting
    // recording sub-resources gated by lib/meeting-read-auth.ts. This route
    // is polled both by signed-in users and sessionless guests, so identify
    // the caller the same way lib/meeting-read-auth.ts does: a session means
    // a real user, no session means a guest.
    const participantToken = createParticipantToken({
      meetingId,
      participantId,
      participantName,
      role: approvedData.role,
      isGuest: !session,
      ...(session ? { userId: session.user.id } : {}),
    });

    return NextResponse.json({
      status: "approved",
      token: approvedData.token,
      role: approvedData.role,
      groupId: approvedData.groupId,
      participantToken,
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
