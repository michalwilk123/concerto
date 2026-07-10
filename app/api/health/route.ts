import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { subsystemHeartbeat } from "@/db/schema";

// Point Dokploy's (or any orchestrator's) health check here. 503s when
// either the DB is unreachable or the recording-sweep background loop looks
// dead/wedged — a plain "process is up, Next answers 200" check can't see
// either of those, which is exactly the "monitoring is incomplete" gap this
// closes (see lib/observability.ts / db's `subsystem_heartbeat` table).
const BOOT_GRACE_MS = 60_000;
const SWEEP_STALE_MS = 45_000;

// This module's load time is a reasonable proxy for "when this process
// booted" for the case where no heartbeat row exists yet at all (recording
// service hasn't run its first sweep). Once a row exists, its own
// `process_started_at` (set by lib/observability.ts on every
// heartbeat/attempt write) is authoritative instead.
const MODULE_LOADED_AT = Date.now();

export async function GET() {
  try {
    await db.execute(sql`select 1`);
  } catch (err) {
    console.error("[health] database unavailable:", err);
    return Response.json({ status: "error", reason: "database unavailable" }, { status: 503 });
  }

  let heartbeatRow: typeof subsystemHeartbeat.$inferSelect | undefined;
  try {
    [heartbeatRow] = await db
      .select()
      .from(subsystemHeartbeat)
      .where(eq(subsystemHeartbeat.subsystem, "recording-sweep"))
      .limit(1);
  } catch (err) {
    console.error("[health] failed to read recording-sweep heartbeat:", err);
    return Response.json({ status: "error", reason: "heartbeat unavailable" }, { status: 503 });
  }

  const now = Date.now();

  // A row may belong to the process that just died. Give this process its
  // full boot window to start the sweep and stamp its own processStartedAt
  // before judging any durable row left by its predecessor.
  if (now - MODULE_LOADED_AT < BOOT_GRACE_MS) {
    return Response.json({ status: "ok", recordingSweep: "booting" });
  }

  if (!heartbeatRow) {
    return Response.json(
      { status: "error", reason: "recording-sweep heartbeat missing" },
      { status: 503 },
    );
  }

  if (now - heartbeatRow.processStartedAt.getTime() < BOOT_GRACE_MS) {
    return Response.json({ status: "ok", recordingSweep: "booting" });
  }

  const lastSuccessMs = heartbeatRow.lastSuccessAt?.getTime() ?? null;
  if (lastSuccessMs === null || now - lastSuccessMs > SWEEP_STALE_MS) {
    return Response.json(
      { status: "error", reason: "recording-sweep heartbeat stale" },
      { status: 503 },
    );
  }

  return Response.json({ status: "ok" });
}
