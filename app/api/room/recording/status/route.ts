import { eq } from "drizzle-orm";
import { type NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { user } from "@/db/schema";
import { authorizeMeetingRead } from "@/lib/meeting-read-auth";
import { recordingService } from "@/lib/services/recording-service";

export async function GET(request: NextRequest) {
  recordingService.ensureBackgroundJobsStarted();

  const { searchParams } = new URL(request.url);
  const meetingId = searchParams.get("meetingId");
  if (!meetingId) {
    return NextResponse.json({ error: "meetingId is required" }, { status: 400 });
  }

  const auth = await authorizeMeetingRead(request, meetingId);
  if (!auth.ok) return auth.error;

  const active = await recordingService.getActiveRecording(meetingId);
  if (!active) {
    return NextResponse.json({ active: null });
  }

  let startedByName: string | null = null;
  if (active.startedById) {
    const [starter] = await db
      .select({ name: user.name })
      .from(user)
      .where(eq(user.id, active.startedById))
      .limit(1);
    startedByName = starter?.name ?? null;
  }

  return NextResponse.json({
    active: {
      audioId: active.id,
      startedByName,
      startedAt: active.startedAt.toISOString(),
    },
  });
}
