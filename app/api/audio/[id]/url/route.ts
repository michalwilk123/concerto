import { type NextRequest, NextResponse } from "next/server";
import { requireAuth, requireGroupMember } from "@/lib/auth-helpers";
import { getAudioById, getAudioPlaybackUrl } from "@/lib/services/audio-service";

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { error: authError, session } = await requireAuth();
  if (authError) return authError;

  const { id } = await params;

  const row = await getAudioById(id);
  if (!row) {
    return NextResponse.json({ error: "Recording not found" }, { status: 404 });
  }

  const { error } = await requireGroupMember(row.groupId, session);
  if (error) return error;

  if (row.status !== "ready" || !row.r2Key) {
    return NextResponse.json({ error: "Recording is not ready" }, { status: 409 });
  }

  const download = req.nextUrl.searchParams.get("download") === "1";
  const result = await getAudioPlaybackUrl(row, { download });
  if (!result) {
    return NextResponse.json({ error: "Recording is not ready" }, { status: 409 });
  }

  return NextResponse.json(
    { url: result.url, expiresAt: result.expiresAt.toISOString() },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}
