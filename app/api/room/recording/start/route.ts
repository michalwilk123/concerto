import { eq } from "drizzle-orm";
import { type NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { meeting } from "@/db/schema";
import { determineRole } from "@/lib/api-helpers";
import { recordingErrorDetails } from "@/lib/audio-recorder/diagnostics";
import { recordingServerDiagnostic } from "@/lib/audio-recorder/diagnostics-server";
import { getSessionOrNull } from "@/lib/auth-helpers";
import { AlreadyRecordingError, recordingService } from "@/lib/services/recording-service";

export async function POST(request: NextRequest) {
  const requestId = request.headers.get("x-request-id") ?? crypto.randomUUID();
  const startedAt = Date.now();
  recordingService.ensureBackgroundJobsStarted();

  const body = await request.json().catch(() => null);
  const meetingId = typeof body?.meetingId === "string" ? body.meetingId : "";
  recordingServerDiagnostic("start.route.received", {
    requestId,
    meetingId,
    body,
    url: request.url,
    method: request.method,
    headers: Object.fromEntries(request.headers.entries()),
  });
  if (!meetingId) {
    return NextResponse.json({ error: "meetingId is required" }, { status: 400 });
  }

  const session = await getSessionOrNull();
  recordingServerDiagnostic("start.route.session.checked", {
    requestId,
    meetingId,
    authenticated: Boolean(session),
    user: session?.user ?? null,
  });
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
  recordingServerDiagnostic("start.route.role.checked", {
    requestId,
    meetingId,
    groupId: meetingRow.groupId,
    userId: session.user.id,
    accountRole: session.user.role,
    effectiveRole: role,
  });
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

    recordingServerDiagnostic("start.route.succeeded", {
      requestId,
      meetingId,
      groupId: meetingRow.groupId,
      userId: session.user.id,
      audioRow: row,
      uploadEndpoint: "/api/audio-upload",
      durationMs: Date.now() - startedAt,
    });

    return NextResponse.json({
      audioId: row.id,
      recorderSessionId: row.recorderSessionId,
      uploadEndpoint: "/api/audio-upload",
    });
  } catch (err) {
    recordingServerDiagnostic("start.route.failed", {
      requestId,
      meetingId,
      groupId: meetingRow.groupId,
      userId: session.user.id,
      durationMs: Date.now() - startedAt,
      ...recordingErrorDetails(err),
    });
    if (err instanceof AlreadyRecordingError) {
      return NextResponse.json({ error: err.message }, { status: 409 });
    }
    console.error("[room/recording/start] failed:", err);
    return NextResponse.json({ error: "Failed to start recording" }, { status: 500 });
  }
}
