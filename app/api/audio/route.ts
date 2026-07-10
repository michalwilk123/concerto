import { type NextRequest, NextResponse } from "next/server";
import { requireGroupMember } from "@/lib/auth-helpers";
import { listGroupAudio } from "@/lib/services/audio-service";
import type { AudioListItem } from "@/types/audio";

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const groupId = searchParams.get("groupId");

  if (!groupId) {
    return NextResponse.json({ error: "groupId is required" }, { status: 400 });
  }

  const { error } = await requireGroupMember(groupId);
  if (error) return error;

  const rows = await listGroupAudio(groupId);

  const recordings: AudioListItem[] = rows.map((row) => ({
    id: row.id,
    name: row.name,
    meetingId: row.meetingId,
    meetingName: row.meetingName,
    startedById: row.startedById,
    startedByName: row.startedByName,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
    durationSec: row.durationSec,
    fileSize: row.fileSize,
    status: row.status,
    partial: row.partial,
    failureReason: row.failureReason,
    createdAt: row.createdAt,
  }));

  return NextResponse.json({ recordings });
}
