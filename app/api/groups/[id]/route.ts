import { and, eq } from "drizzle-orm";
import { type NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { audio as audioTable, group, groupMember } from "@/db/schema";
import { requireAdmin, requireGroupMember } from "@/lib/auth-helpers";
import { deleteObjects, listObjects } from "@/lib/s3-client";

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;

  const { error, session } = await requireGroupMember(id);
  if (error) return error;

  const [g] = await db.select().from(group).where(eq(group.id, id)).limit(1);
  if (!g) {
    return NextResponse.json({ error: "Group not found" }, { status: 404 });
  }

  // The viewer's own per-group membership role — distinct from the global
  // `user.role`. A global teacher/admin may only be a 'student' member of
  // this specific group (or not a member at all), and a global student may
  // be this group's 'teacher'; UI privilege checks must key off this, not
  // the global role, to match what the backend (requireGroupTeacher) actually
  // enforces. Null when the viewer has no membership row (e.g. a global
  // admin who was never added as a member).
  const [membership] = await db
    .select({ role: groupMember.role })
    .from(groupMember)
    .where(and(eq(groupMember.groupId, id), eq(groupMember.userId, session.user.id)))
    .limit(1);

  return NextResponse.json({ ...g, myRole: membership?.role ?? null });
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;

  const { error } = await requireAdmin();
  if (error) return error;

  const body = await req.json();
  const { name } = body;

  if (!name || typeof name !== "string" || !name.trim()) {
    return NextResponse.json({ error: "Group name is required" }, { status: 400 });
  }

  const [updated] = await db
    .update(group)
    .set({ name: name.trim() })
    .where(eq(group.id, id))
    .returning();

  if (!updated) {
    return NextResponse.json({ error: "Group not found" }, { status: 404 });
  }

  return NextResponse.json(updated);
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;

  const { error } = await requireAdmin();
  if (error) return error;

  const [existing] = await db
    .select({ isDefault: group.isDefault })
    .from(group)
    .where(eq(group.id, id))
    .limit(1);
  if (!existing) {
    return NextResponse.json({ error: "Group not found" }, { status: 404 });
  }
  if (existing?.isDefault) {
    return NextResponse.json({ error: "The default group cannot be deleted" }, { status: 403 });
  }

  // Audio rows cascade with the group, but the R2 objects they point to don't —
  // delete them first so we never orphan bytes in the bucket.
  const audioRows = await db
    .select({ r2Key: audioTable.r2Key, status: audioTable.status })
    .from(audioTable)
    .where(eq(audioTable.groupId, id));
  if (audioRows.some((audio) => audio.status === "recording" || audio.status === "processing")) {
    return NextResponse.json(
      { error: "This group has a recording that is active or finalizing" },
      { status: 409 },
    );
  }
  // Ordinary repertoire files live below the group prefix. listObjects is
  // paginated, and deleteObjects chunks requests to the S3 1,000-key limit.
  // Audio keys can overlap in legacy data, so deduplicate the combined set.
  const fileObjects = await listObjects(`${id}/`);
  const objectKeys = new Set(fileObjects.map((object) => object.key));
  for (const row of audioRows) {
    if (row.r2Key) objectKeys.add(row.r2Key);
  }
  if (objectKeys.size > 0) {
    await deleteObjects([...objectKeys]);
  }

  const [deleted] = await db.delete(group).where(eq(group.id, id)).returning();
  if (!deleted) {
    return NextResponse.json({ error: "Group not found" }, { status: 404 });
  }

  return NextResponse.json({ success: true });
}
