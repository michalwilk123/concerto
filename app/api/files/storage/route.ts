import { and, eq, isNotNull, sql } from "drizzle-orm";
import { type NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { audio as audioTable } from "@/db/schema";
import { requireGroupMember } from "@/lib/auth-helpers";
import { listObjects } from "@/lib/s3-client";

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const groupId = searchParams.get("groupId");

  if (!groupId) {
    return NextResponse.json({ error: "groupId is required" }, { status: 400 });
  }

  const { error } = await requireGroupMember(groupId);
  if (error) return error;

  const objects = await listObjects(`${groupId}/`);
  const filesBytes = objects.reduce((sum, o) => sum + o.size, 0);

  // Audio recordings live under their own R2 prefix (audio-recordings/), so
  // the scan above never sees them — add their bytes from the DB explicitly.
  const [audioBytesRow] = await db
    .select({ total: sql<string>`coalesce(sum(${audioTable.fileSize}), 0)` })
    .from(audioTable)
    .where(and(eq(audioTable.groupId, groupId), isNotNull(audioTable.fileSize)));
  const audioBytes = Number(audioBytesRow?.total ?? 0);

  return NextResponse.json({ totalBytes: filesBytes + audioBytes });
}
