import { eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { type NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { meeting } from "@/db/schema";
import {
  buildRoomTeardownOps,
  createRealtimeKitParticipant,
  ensureRealtimeKitMeetingForGate,
  getOrRestoreRoom,
} from "@/lib/api-helpers";
import { getSessionOrNull } from "@/lib/auth-helpers";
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

  // This route is meant for sessionless guests — app/meet/[key]/page.tsx now
  // routes any signed-in user through the authenticated /api/room/join flow
  // instead. But if a signed-in session is ever presented here anyway (e.g. a
  // stale client, a future caller), bind the waiting-room entry/approval to
  // that userId rather than leaving it unbound. An unbound (guest) approval
  // can only ever be claimed by a sessionless poller (see
  // canClaimApprovedToken in lib/room-store.ts), so without this a signed-in
  // caller who lands here would be 403'd by /api/room/status forever.
  const session = await getSessionOrNull();

  // Guests may only join 'link' meetings — everything else requires signing in.
  const [meetingRow] = await db.select().from(meeting).where(eq(meeting.id, meetingId)).limit(1);

  if (meetingRow && meetingRow.accessPolicy !== "link") {
    return NextResponse.json(
      { error: "This meeting is private. You need to be a group member to join." },
      { status: 403 },
    );
  }

  let currentRoom = rooms.get(meetingId) ?? room;
  const role = "student" as const;
  const actor = { kind: "guest" as const };
  const policy = {
    accessPolicy: (meetingRow?.accessPolicy as AccessPolicy) ?? "link",
    requiresApproval: meetingRow?.requiresApproval === true,
    scheduledStart: meetingRow?.scheduledStart ?? null,
    scheduledDurationMinutes: meetingRow?.scheduledDurationMinutes ?? null,
  };
  const now = new Date();

  // Only spin up the RTK meeting if this join attempt will actually be
  // admitted (or enqueued into the approval waiting room) — a guest who gets
  // waiting_for_start/waiting_for_host/access_denied must not create one.
  try {
    currentRoom = await ensureRealtimeKitMeetingForGate({
      meetingId,
      room: currentRoom,
      policy,
      actor,
      now,
      logPrefix: "room/guest-join",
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
      userId: session?.user.id,
      now,
      createParticipant: async () => {
        console.log(
          `[room/guest-join] Adding participant ${participantName} to rtkMeetingId=${currentRoom.rtkMeetingId} (meetingId=${meetingId})`,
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
        `[room/guest-join] ${participantName} status=${joinResult.status} in meeting ${meetingId}`,
      );
      return NextResponse.json({ status: joinResult.status, participantId });
    }

    if (joinResult.status === "waiting_for_start") {
      console.log(
        `[room/guest-join] ${participantName} status=${joinResult.status} in meeting ${meetingId}`,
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
        `[room/guest-join] ${participantName} status=${joinResult.status} in meeting ${meetingId}`,
      );
      // 200 + status — see F6.
      return NextResponse.json({ status: joinResult.status, participantId });
    }

    if (joinResult.status === "access_denied") {
      return NextResponse.json(
        { error: "This meeting is private. You need to be a group member to join." },
        { status: 403 },
      );
    }

    console.log(`Guest ${participantName} joined meeting: ${meetingId} as ${role}`);

    const participantToken = createParticipantToken({
      meetingId,
      participantId,
      participantName,
      role,
      isGuest: !session,
      ...(session ? { userId: session.user.id } : {}),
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
    console.error("Failed to join meeting as guest:", err);
    return NextResponse.json(
      { error: "Failed to join meeting. Check RealtimeKit configuration." },
      { status: 502 },
    );
  }
}
