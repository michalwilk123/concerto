import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/db";
import { subsystemHeartbeat } from "@/db/schema";
import { requireAdmin } from "@/lib/auth-helpers";

// Read-only companion to app/api/monitoring/errors/route.ts — backs the
// health strip atop the admin Monitoring tab (see
// components/manage/MonitoringHealthStrip.tsx). Exposes the same
// subsystem_heartbeat row app/api/health/route.ts gates the orchestrator's
// health check on, so an admin can see recording-sweep's last-success age
// without shell access to the DB. There is only one subsystem in this app
// today ("recording-sweep"), so this intentionally isn't parameterized.
export async function GET() {
  const { error } = await requireAdmin();
  if (error) return error;

  const [row] = await db
    .select()
    .from(subsystemHeartbeat)
    .where(eq(subsystemHeartbeat.subsystem, "recording-sweep"))
    .limit(1);

  return NextResponse.json({ heartbeat: row ?? null });
}
