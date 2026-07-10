import { desc, inArray, isNull } from "drizzle-orm";
import { type NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { operationalError } from "@/db/schema";
import { requireAdmin } from "@/lib/auth-helpers";

// Backs the admin-only Monitoring tab (components/manage/MonitoringTable.tsx).
// GET: newest 100 unresolved buckets. POST: resolve one or more by id.
export async function GET() {
  const { error } = await requireAdmin();
  if (error) return error;

  const rows = await db
    .select()
    .from(operationalError)
    .where(isNull(operationalError.resolvedAt))
    .orderBy(desc(operationalError.lastSeenAt))
    .limit(100);

  return NextResponse.json({ errors: rows });
}

export async function POST(request: NextRequest) {
  const { error, session } = await requireAdmin();
  if (error) return error;

  const body = await request.json().catch(() => null);
  const ids: number[] = Array.isArray(body?.ids)
    ? body.ids.filter((id: unknown): id is number => Number.isSafeInteger(id) && (id as number) > 0)
    : Number.isSafeInteger(body?.id) && body.id > 0
      ? [body.id]
      : [];

  if (ids.length === 0) {
    return NextResponse.json({ error: "id or ids is required" }, { status: 400 });
  }

  await db
    .update(operationalError)
    .set({ resolvedAt: new Date(), resolvedBy: session.user.id })
    .where(inArray(operationalError.id, ids));

  return NextResponse.json({ success: true });
}
