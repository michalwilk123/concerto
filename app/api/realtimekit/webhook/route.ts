import { type NextRequest, NextResponse } from "next/server";
import { kickAllActiveSessionParticipants } from "@/lib/realtimekit";
import { rooms } from "@/lib/room-store";
import { MeetingRoomService } from "@/lib/services/meeting-room-service";

const TEACHER_GRACE_PERIOD_MS = 15_000;
const meetingRoomService = new MeetingRoomService({
  teacherGracePeriodMs: TEACHER_GRACE_PERIOD_MS,
});

/** Find the DB meeting ID for a given RTK meeting ID by scanning rooms */
function findMeetingIdByRtkId(rtkMeetingId: string): string | undefined {
  for (const [meetingId, room] of rooms) {
    if (room.rtkMeetingId === rtkMeetingId) return meetingId;
  }
  return undefined;
}

export async function POST(request: NextRequest) {
  try {
    const event = await request.json();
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
      const participantName = event.participant?.name;

      if (participantName) {
        meetingRoomService.handleParticipantLeft({
          meetingId,
          room,
          participantName,
          kickAllParticipants: async (rtkMeetingId) => {
            await kickAllActiveSessionParticipants(rtkMeetingId);
          },
          deleteMeetingRoom: (id) => {
            rooms.delete(id);
          },
        });
      }
    }

    if (event.event === "meeting.participantJoined") {
      const participantName = event.participant?.name;

      if (participantName) {
        meetingRoomService.handleParticipantJoined({ room, participantName });
      }
    }
  } catch (err) {
    console.error("Webhook error:", err);
  }
  return new NextResponse(null, { status: 200 });
}
