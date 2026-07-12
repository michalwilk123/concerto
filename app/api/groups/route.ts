import { eq, getTableColumns, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { type NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { group, groupMember } from "@/db/schema";
import { requireAdmin, requireAuth } from "@/lib/auth-helpers";
import { applyDefaultFolderTemplate } from "@/lib/services/folder-template";

const memberCount = sql<number>`(select count(*)::int from ${groupMember} where ${groupMember.groupId} = ${group.id})`;

export async function GET() {
  const { error, session } = await requireAuth();
  if (error) return error;

  // Admin sees all groups
  if (session.user.role === "admin") {
    const groups = await db.select({ ...getTableColumns(group), memberCount }).from(group);
    return NextResponse.json(groups.map((item) => ({ ...item, myRole: null })));
  }

  // Regular users see only their groups
  const memberships = await db
    .select({ ...getTableColumns(group), memberCount, myRole: groupMember.role })
    .from(groupMember)
    .innerJoin(group, eq(groupMember.groupId, group.id))
    .where(eq(groupMember.userId, session.user.id));

  return NextResponse.json(memberships);
}

export async function POST(req: NextRequest) {
  const { error, session } = await requireAdmin();
  if (error) return error;

  const body = await req.json();
  const { name } = body;

  if (!name || typeof name !== "string" || !name.trim()) {
    return NextResponse.json({ error: "Group name is required" }, { status: 400 });
  }

  const groupId = nanoid();
  const [inserted] = await db.insert(group).values({ id: groupId, name: name.trim() }).returning();

  // Best-effort: the group is usable without its starter folders, and the
  // seed script can backfill them later.
  try {
    await applyDefaultFolderTemplate(groupId);
  } catch (err) {
    console.error(`Failed to create default folders for group ${groupId}:`, err);
  }

  return NextResponse.json(inserted, { status: 201 });
}
