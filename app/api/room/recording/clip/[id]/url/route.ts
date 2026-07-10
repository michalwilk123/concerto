import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { authorizeMeetingRead } from "@/lib/meeting-read-auth";
import { getAudioById, getAudioPlaybackUrl } from "@/lib/services/audio-service";

// Presigned playback URL for a single clip, scoped to the meeting it belongs
// to (still expires, just long enough — see PLAYBACK_URL_TTL_SECONDS in
// audio-service.ts — to survive seeking around a full clip). Everyone
// currently in that meeting (incl. guests
// via participant token) may fetch it, per the "in-meeting playback" product
// decision — cross-meeting probing is blocked by the explicit meetingId
// match below, not just by authorizeMeetingRead's own meeting lookup.
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const meetingId = req.nextUrl.searchParams.get("meetingId");
  if (!meetingId) {
    return NextResponse.json({ error: "meetingId is required" }, { status: 400 });
  }

  const auth = await authorizeMeetingRead(req, meetingId);
  if (!auth.ok) return auth.error;

  const row = await getAudioById(id);
  if (!row || row.meetingId !== meetingId) {
    return NextResponse.json({ error: "Recording not found" }, { status: 404 });
  }

  if (row.status !== "ready" || !row.r2Key) {
    return NextResponse.json({ error: "Recording is not ready yet" }, { status: 409 });
  }

  const playback = await getAudioPlaybackUrl(row);
  if (!playback) {
    return NextResponse.json({ error: "Recording is not ready yet" }, { status: 409 });
  }

  return NextResponse.json(
    { url: playback.url, expiresAt: playback.expiresAt.toISOString() },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}
