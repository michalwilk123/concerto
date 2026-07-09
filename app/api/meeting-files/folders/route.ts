import { and, eq, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { type NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { folder } from "@/db/schema";
import { requireGroupMember, requireGroupTeacher } from "@/lib/auth-helpers";
import {
  getMeetingFolderContext,
  getOrCreateMeetingFolder,
} from "@/lib/services/meeting-files-service";

// See app/api/meeting-files/route.ts for the design note: meeting folders are
// plain group folders parented under Repertoires/<meeting name>
// (meeting.filesFolderId), lazily created on first write.

export async function GET(req: NextRequest) {
  const { searchParams } = req.nextUrl;
  const meetingId = searchParams.get("meetingId");
  if (!meetingId) return NextResponse.json({ error: "meetingId is required" }, { status: 400 });

  const context = await getMeetingFolderContext(meetingId);
  if (!context) return NextResponse.json({ error: "Meeting not found" }, { status: 404 });

  const { error } = await requireGroupMember(context.groupId);
  if (error) return error;

  // Explicit parentId (browsing a subfolder) or the meeting's own root
  // folder. No folder yet -> nothing to list (read-only, no lazy creation).
  const parentId = searchParams.get("parentId") || context.folderId;
  if (!parentId) return NextResponse.json([]);

  const folders = await db
    .select()
    .from(folder)
    .where(and(eq(folder.groupId, context.groupId), eq(folder.parentId, parentId)));
  return NextResponse.json(folders);
}

export async function POST(req: NextRequest) {
  const { name, meetingId, parentId } = await req.json();

  if (!meetingId) return NextResponse.json({ error: "meetingId is required" }, { status: 400 });
  if (!name || typeof name !== "string" || !name.trim()) {
    return NextResponse.json({ error: "Folder name is required" }, { status: 400 });
  }

  const context = await getMeetingFolderContext(meetingId);
  if (!context) return NextResponse.json({ error: "Meeting not found" }, { status: 404 });

  const { error } = await requireGroupTeacher(context.groupId);
  if (error) return error;

  // Explicit parentId or the meeting's own root folder, lazily created here
  // since this is a write path.
  const effectiveParentId = parentId || (await getOrCreateMeetingFolder(meetingId)).folderId;

  const trimmedName = name.trim();
  const existing = await db
    .select({ id: folder.id })
    .from(folder)
    .where(
      and(
        eq(folder.groupId, context.groupId),
        sql`lower(${folder.name}) = lower(${trimmedName})`,
        eq(folder.parentId, effectiveParentId),
      ),
    )
    .limit(1);

  if (existing.length > 0) {
    return NextResponse.json(
      { error: "A folder with this name already exists here" },
      { status: 409 },
    );
  }

  const [inserted] = await db
    .insert(folder)
    .values({
      id: nanoid(),
      name: trimmedName,
      groupId: context.groupId,
      parentId: effectiveParentId,
      meetingId: null,
    })
    .returning();

  return NextResponse.json(inserted);
}
