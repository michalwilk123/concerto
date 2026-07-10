import { eq } from "drizzle-orm";
import { type NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { meeting } from "@/db/schema";
import { determineRole } from "@/lib/api-helpers";
import { getSessionOrNull } from "@/lib/auth-helpers";
import { AlreadyRecordingError, recordingService } from "@/lib/services/recording-service";

export async function POST(request: NextRequest) {
  recordingService.ensureBackgroundJobsStarted();

  const body = await request.json().catch(() => null);
  const meetingId = typeof body?.meetingId === "string" ? body.meetingId : "";
  if (!meetingId) {
    return NextResponse.json({ error: "meetingId is required" }, { status: 400 });
  }

  const session = await getSessionOrNull();
  if (!session) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  }

  const [meetingRow] = await db
    .select({ groupId: meeting.groupId })
    .from(meeting)
    .where(eq(meeting.id, meetingId))
    .limit(1);
  if (!meetingRow) {
    return NextResponse.json({ error: "Meeting not found" }, { status: 404 });
  }

  const role = await determineRole(meetingRow.groupId, session.user.id, session.user.role);
  if (role !== "teacher") {
    return NextResponse.json(
      { error: "Only teachers or admins may start a recording" },
      { status: 403 },
    );
  }

  try {
    const row = await recordingService.startRecording({
      meetingId,
      groupId: meetingRow.groupId,
      startedById: session.user.id,
      startedByName: session.user.name,
    });

    return NextResponse.json({
      audioId: row.id,
      recorderSessionId: row.recorderSessionId,
      uploadEndpoint: "/api/audio-upload",
    });
  } catch (err) {
    if (err instanceof AlreadyRecordingError) {
      return NextResponse.json({ error: err.message }, { status: 409 });
    }
    console.error("[room/recording/start] failed:", err);
    return NextResponse.json({ error: "Failed to start recording" }, { status: 500 });
  }
}
