import { type NextRequest, NextResponse } from "next/server";
import { kickAllActiveSessionParticipants } from "@/lib/realtimekit";
import { authenticateRealtimeKitWebhook } from "@/lib/realtimekit-webhook";
import { rooms } from "@/lib/room-store";
// Use the shared production singleton (wired to the real RecordingService in
// lib/services/meeting-room.ts) rather than a locally-constructed instance —
// a local `new MeetingRoomService()` here would default to the no-op
// recording lifecycle, so the all-teachers-left grace-timeout teardown would
// silently never stop an active recording.
import { meetingRoomService } from "@/lib/services/meeting-room";

/** Find the DB meeting ID for a given RTK meeting ID by scanning rooms */
function findMeetingIdByRtkId(rtkMeetingId: string): string | undefined {
  for (const [meetingId, room] of rooms) {
    if (room.rtkMeetingId === rtkMeetingId) return meetingId;
  }
  return undefined;
}

export async function POST(request: NextRequest) {
  try {
    const auth = await authenticateRealtimeKitWebhook(request);
    if (!auth.ok) {
      // 401: verifiably invalid/forged — permanent reject. 503: could not be
      // verified at all (key fetch failed) — retryable, so RTK redelivers
      // the event once verification is possible again instead of it being
      // lost (see lib/realtimekit-webhook.ts's doc comment).
      const message =
        auth.status === 503
          ? "RealtimeKit webhook signature could not be verified"
          : "Invalid RealtimeKit signature";
      return new NextResponse(message, { status: auth.status });
    }
    const body = auth.body;
    const event = JSON.parse(body.toString("utf8"));
    console.log(
      `[webhook] Received event: ${event.event}, rtkMeetingId: ${event.meeting?.id ?? "NONE"}`,
    );

    const rtkMeetingId = event.meeting?.id;
    if (!rtkMeetingId) {
      return new NextResponse(null, { status: 200 });
    }

    const meetingId = findMeetingIdByRtkId(rtkMeetingId);
    if (!meetingId) {
      return new NextResponse(null, { status: 200 });
    }

    const room = rooms.get(meetingId);
    if (!room) {
      return new NextResponse(null, { status: 200 });
    }

    if (event.event === "meeting.participantLeft") {
      const participantId = event.participant?.customParticipantId;

      if (participantId) {
        // Scheduling fields come from the room cache (see Room's doc
        // comment / finding F4) instead of a fresh SELECT on every
        // participantLeft webhook — the room is kept in sync at
        // create/restore time and by the meetings PATCH route.
        meetingRoomService.handleParticipantLeft({
          meetingId,
          room,
          participantId,
          scheduledStart: room.scheduledStart,
          scheduledDurationMinutes: room.scheduledDurationMinutes,
          kickAllParticipants: async () => {
            if (!room.rtkMeetingId) return;
            await kickAllActiveSessionParticipants(room.rtkMeetingId);
          },
          deleteMeetingRoom: (id) => {
            rooms.delete(id);
          },
        });
      }
    }

    if (event.event === "meeting.participantJoined") {
      const participantId = event.participant?.customParticipantId;

      if (participantId) {
        meetingRoomService.handleParticipantJoined({ room, participantId });
      }
    }
  } catch (err) {
    console.error("Webhook error:", err);
    return new NextResponse(null, { status: 500 });
  }
  return new NextResponse(null, { status: 200 });
}
