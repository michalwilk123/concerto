// Shared in-meeting read-authorization gate. Anything that lets a participant
// read a *specific meeting's* live sub-resources (recording status, the
// in-meeting clip list, guest presigned clip URLs, and — per the recorder
// plan — the guest websocket upgrade) should funnel through here rather than
// re-deriving "is this caller allowed to see this meeting" ad hoc.
//
// Two paths:
//   - Session users: admin, or a member of the meeting's group (mirrors the
//     gate in app/api/chat/messages/route.ts's GET — the closest existing
//     precedent for a meeting sub-resource read check), plus the existing
//     'assigned' access-policy gate for non-teachers.
//   - Guests (no session): must present a signed participant token (see
//     lib/participant-token.mjs) scoped to this exact meetingId. A bare
//     participantName is impersonable and is never sufficient here.
import { eq } from "drizzle-orm";
import { type NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { meeting } from "@/db/schema";
import { requireMeetingAssignedAccess } from "@/lib/api-helpers";
import { getSessionOrNull, requireAuth, requireGroupMember } from "@/lib/auth-helpers";
import { PARTICIPANT_TOKEN_HEADER, verifyParticipantToken } from "@/lib/participant-token.mjs";
import { rooms } from "@/lib/room-store";

export interface MeetingReadViewer {
  isGuest: boolean;
  userId?: string;
  participantName?: string;
}

export type MeetingReadAuthResult =
  | { ok: true; viewer: MeetingReadViewer }
  | { ok: false; error: NextResponse };

function unauthorized(message: string) {
  return { ok: false as const, error: NextResponse.json({ error: message }, { status: 401 }) };
}

function forbidden(message: string) {
  return { ok: false as const, error: NextResponse.json({ error: message }, { status: 403 }) };
}

export async function authorizeMeetingRead(
  req: NextRequest,
  meetingId: string,
): Promise<MeetingReadAuthResult> {
  const [mtg] = await db
    .select({ groupId: meeting.groupId, accessPolicy: meeting.accessPolicy })
    .from(meeting)
    .where(eq(meeting.id, meetingId))
    .limit(1);

  if (!mtg) {
    return {
      ok: false,
      error: NextResponse.json({ error: "Meeting not found" }, { status: 404 }),
    };
  }

  const session = await getSessionOrNull();

  if (session) {
    if (mtg.accessPolicy === "link") {
      // 'link' meetings admit any signed-in user, same rule as the join gate.
      const { error } = await requireAuth(session);
      if (error) return { ok: false, error };
    } else {
      const { error } = await requireGroupMember(mtg.groupId, session);
      if (error) return { ok: false, error };

      const assignedError = await requireMeetingAssignedAccess({
        meetingId,
        groupId: mtg.groupId,
        accessPolicy: mtg.accessPolicy,
        userId: session.user.id,
        userRole: session.user.role,
      });
      if (assignedError) return { ok: false, error: assignedError };
    }

    return { ok: true, viewer: { isGuest: false, userId: session.user.id } };
  }

  // No session — guest path: require a signed, still-valid, meeting-scoped
  // participant token.
  const token = req.headers.get(PARTICIPANT_TOKEN_HEADER);
  if (!token) {
    return unauthorized("Not authenticated");
  }

  const payload = verifyParticipantToken(token);
  if (!payload || payload.meetingId !== meetingId) {
    return forbidden("Invalid or expired participant token");
  }

  // Live-presence requirement (security fix): a guest's participant token is
  // valid for up to 12h, but the product rule is "guest access lasts only
  // for the duration of the meeting". The in-memory Room (lib/room-store.ts)
  // is the source of truth for "still in the meeting" — its
  // `participants` map gets an entry the instant a guest successfully joins
  // (createRealtimeKitParticipant, called from both room/guest-join and
  // room/waiting/approve) and loses that entry the instant they leave
  // (MeetingRoomService.handleParticipantLeft, driven by the RTK
  // "participantLeft" webhook) or are kicked (MeetingRoomService.
  // kickParticipant, called synchronously from room/kick — no webhook round
  // trip needed for that path). If the meeting has ended or the server
  // restarted, the room itself is gone (rooms.delete in endMeeting / the
  // all-teachers-left grace timeout, or simply never restored after a
  // restart) — deliberately NOT using getOrRestoreRoom here, since that
  // would recreate an empty room from the DB row and mask "meeting is over"
  // behind a room that exists but has no participants; a plain `rooms.get`
  // gives the correct fail-closed answer either way.
  const room = rooms.get(meetingId);
  const liveParticipant = room?.participants.get(payload.participantId);
  if (!liveParticipant || liveParticipant.participantName !== payload.participantName) {
    return forbidden("Guest is no longer present in this meeting");
  }

  return {
    ok: true,
    viewer: { isGuest: true, participantName: payload.participantName },
  };
}
