import { eq } from "drizzle-orm";
import { type NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { meeting } from "@/db/schema";
import { determineRole } from "@/lib/api-helpers";
import { recordingServerDiagnostic } from "@/lib/audio-recorder/diagnostics-server";
import { getSessionOrNull } from "@/lib/auth-helpers";
import { getAudioById } from "@/lib/services/audio-service";
import { recordingService } from "@/lib/services/recording-service";

// PINNED CONTRACT (finding 5, server side): POST body =
// `{ meetingId, audioId?, failureReason? }`.
//   - `audioId` present: stop EXACTLY that recording via a CAS keyed on its
//     id (recordingService.stopRecording already targets a specific
//     `audioId`, never "whichever is active now"). A stale `audioId` that
//     has already reached a terminal/non-recording state is an idempotent
//     no-op success (`stopped: false`), not an error, and it never touches a
//     different (e.g. newer sequential) recording.
//   - `audioId` absent: legacy/no-arg behavior is preserved unchanged — stop
//     whatever is currently active for `meetingId`.
// This matters because the client can drain buffered chunks for up to 2
// minutes before calling this endpoint; re-deriving "the active recording"
// at call time (the old behavior, unconditionally) could kill a NEWER
// recording that started for the same meeting while the stop was in flight
// (Ticket 13 decision 13: sequential recording starts immediately on stop).
export async function POST(request: NextRequest) {
  const requestId = request.headers.get("x-request-id") ?? crypto.randomUUID();
  const startedAt = Date.now();
  recordingService.ensureBackgroundJobsStarted();

  const body = await request.json().catch(() => null);
  const meetingId = typeof body?.meetingId === "string" ? body.meetingId : "";
  const requestedAudioId =
    typeof body?.audioId === "string" && body.audioId.length > 0 ? body.audioId : null;
  const failureReason = body?.failureReason === "max-duration" ? "max-duration" : null;
  recordingServerDiagnostic("stop.route.received", {
    requestId,
    meetingId,
    requestedAudioId,
    failureReason,
    body,
    url: request.url,
    method: request.method,
    headers: Object.fromEntries(request.headers.entries()),
  });
  if (!meetingId) {
    return NextResponse.json({ error: "meetingId is required" }, { status: 400 });
  }

  const session = await getSessionOrNull();
  recordingServerDiagnostic("stop.route.session.checked", {
    requestId,
    meetingId,
    requestedAudioId,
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
  recordingServerDiagnostic("stop.route.role.checked", {
    requestId,
    meetingId,
    requestedAudioId,
    groupId: meetingRow.groupId,
    userId: session.user.id,
    accountRole: session.user.role,
    effectiveRole: role,
  });
  if (role !== "teacher") {
    return NextResponse.json(
      { error: "Only teachers or admins may stop a recording" },
      { status: 403 },
    );
  }

  let targetAudioId: string;
  if (requestedAudioId) {
    // Resolve the caller's intended recording directly, instead of
    // re-deriving "whichever is active now" for this meeting. Confirm it
    // actually belongs to this meeting before touching it at all — an
    // audioId for a different meeting must 404, never be silently stopped,
    // no matter what status it's in.
    const audioRow = await getAudioById(requestedAudioId);
    if (!audioRow || audioRow.meetingId !== meetingId) {
      return NextResponse.json(
        { error: "No matching recording for this meeting" },
        { status: 404 },
      );
    }
    // A stale audioId whose row legitimately belongs to this meeting but has
    // already left `recording` status (finished/failed/already-processing by
    // the time this delayed stop arrives) is NOT an error here — it falls
    // through to stopRecording's CAS below, which no-ops on it idempotently
    // without affecting whatever (if anything) is currently active.
    targetAudioId = audioRow.id;
  } else {
    const active = await recordingService.getActiveRecording(meetingId);
    if (!active) {
      return NextResponse.json({ error: "No active recording for this meeting" }, { status: 404 });
    }
    targetAudioId = active.id;
  }

  // Any teacher/admin may stop, not only the one who started it. The CAS
  // update inside stopRecording is idempotent — a race with the watchdog, a
  // duplicate stop click, or a stop that targets an audioId that already
  // reached a terminal/non-recording state is a benign no-op success.
  const result = await recordingService.stopRecording({ audioId: targetAudioId, failureReason });

  recordingServerDiagnostic("stop.route.succeeded", {
    requestId,
    meetingId,
    requestedAudioId,
    targetAudioId,
    failureReason,
    stopped: result.stopped,
    durationMs: Date.now() - startedAt,
  });

  return NextResponse.json({ success: true, audioId: targetAudioId, stopped: result.stopped });
}
