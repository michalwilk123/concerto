import { and, eq, isNull, sql } from "drizzle-orm";
import { type NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { file, folder } from "@/db/schema";
import { requireAdmin, requireGroupMember, requireGroupTeacher } from "@/lib/auth-helpers";
import { deleteObjects, listObjects } from "@/lib/s3-client";

// A meeting folder (and its descendants) is now a plain group folder — this
// mirrors app/api/folders/[id]/route.ts exactly, just reachable at the
// historical /api/meeting-files/folders/[id] path for client compat. DELETE
// intentionally matches the group route's requireAdmin (not the old
// requireGroupTeacher): it's the same resource either way it's browsed, so it
// must not have two different authorization levels depending on which tab
// deleted it.

async function deleteFolderRecursive(folderId: string, groupId: string) {
  const prefix = `${groupId}/${folderId}/`;
  const objects = await listObjects(prefix);
  if (objects.length > 0) {
    await deleteObjects(objects.map((o) => o.key));
  }

  const children = await db.select().from(folder).where(eq(folder.parentId, folderId));
  for (const child of children) {
    await deleteFolderRecursive(child.id, groupId);
  }

  await db.delete(file).where(eq(file.folderId, folderId));
  await db.delete(folder).where(eq(folder.id, folderId));
}

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;

  const [folderDoc] = await db.select().from(folder).where(eq(folder.id, id)).limit(1);
  if (!folderDoc) return NextResponse.json({ error: "Folder not found" }, { status: 404 });

  const { error } = await requireGroupMember(folderDoc.groupId);
  if (error) return error;

  return NextResponse.json(folderDoc);
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;

  const [folderDoc] = await db.select().from(folder).where(eq(folder.id, id)).limit(1);
  if (!folderDoc) return NextResponse.json({ error: "Folder not found" }, { status: 404 });

  const { error } = await requireGroupTeacher(folderDoc.groupId);
  if (error) return error;

  const body = await req.json().catch(() => null);
  const { name, parentId } = body ?? {};

  if (name !== undefined && typeof name === "string" && name.trim()) {
    const trimmed = name.trim();
    const parentCondition = folderDoc.parentId
      ? eq(folder.parentId, folderDoc.parentId)
      : isNull(folder.parentId);
    const collision = await db
      .select({ id: folder.id })
      .from(folder)
      .where(and(eq(folder.groupId, folderDoc.groupId), eq(folder.name, trimmed), parentCondition))
      .limit(1);
    if (collision.some((r) => r.id !== id)) {
      return NextResponse.json(
        { error: "A folder with this name already exists here" },
        { status: 409 },
      );
    }
    await db.update(folder).set({ name: trimmed }).where(eq(folder.id, id));
  }

  if (parentId !== undefined) {
    const newParentId = parentId || null;

    const descendants = await db.execute(sql`
      WITH RECURSIVE desc_chain AS (
        SELECT id FROM folder WHERE parent_id = ${id}
        UNION ALL
        SELECT f.id FROM folder f JOIN desc_chain d ON f.parent_id = d.id
      )
      SELECT id FROM desc_chain WHERE id = ${newParentId}
    `);
    if (Array.from(descendants).length > 0) {
      return NextResponse.json(
        { error: "Cannot move folder into its own descendant" },
        { status: 400 },
      );
    }

    const collision = await db
      .select({ id: folder.id })
      .from(folder)
      .where(
        and(
          eq(folder.groupId, folderDoc.groupId),
          eq(folder.name, folderDoc.name),
          newParentId ? eq(folder.parentId, newParentId) : isNull(folder.parentId),
        ),
      )
      .limit(1);
    if (collision.some((r) => r.id !== id)) {
      return NextResponse.json(
        { error: "A folder with this name already exists here" },
        { status: 409 },
      );
    }
    await db.update(folder).set({ parentId: newParentId }).where(eq(folder.id, id));
  }

  const [updated] = await db.select().from(folder).where(eq(folder.id, id)).limit(1);
  return NextResponse.json(updated);
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { error } = await requireAdmin();
  if (error) return error;

  const { id } = await params;

  const [folderDoc] = await db.select().from(folder).where(eq(folder.id, id)).limit(1);
  if (!folderDoc) return NextResponse.json({ error: "Folder not found" }, { status: 404 });

  await deleteFolderRecursive(id, folderDoc.groupId);
  return NextResponse.json({ success: true });
}
