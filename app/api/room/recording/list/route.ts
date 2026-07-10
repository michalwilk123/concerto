import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { authorizeMeetingRead } from "@/lib/meeting-read-auth";
import { listMeetingAudio } from "@/lib/services/audio-service";

// In-meeting audio clips panel data source. Available to everyone currently
// in the meeting, including guests (via a signed participant token) — see
// lib/meeting-read-auth.ts. Includes non-ready rows (recording.../
// processing.../failed) so the panel can show an in-progress entry; never
// exposes r2Key or other internal fields (see MeetingAudioSummary).
export async function GET(req: NextRequest) {
  const meetingId = req.nextUrl.searchParams.get("meetingId");
  if (!meetingId) {
    return NextResponse.json({ error: "meetingId is required" }, { status: 400 });
  }

  const auth = await authorizeMeetingRead(req, meetingId);
  if (!auth.ok) return auth.error;

  const recordings = await listMeetingAudio(meetingId);
  return NextResponse.json({ recordings });
}
