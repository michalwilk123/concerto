import { type NextRequest, NextResponse } from "next/server";
import { getSessionOrNull } from "@/lib/auth-helpers";
import { CLIENT_ERROR_EVENTS, type ClientErrorEvent } from "@/lib/logger";
import { captureError } from "@/lib/observability";

// Backs lib/logger.ts's `persistentError` — authenticated (so this can't
// become an open write-anything-to-the-DB endpoint), allowlisted event
// names only (never free-form client-chosen event strings — same "fixed
// event name" rule captureError enforces server-side), and a 4KB body cap.
const MAX_BODY_BYTES = 4 * 1024;

export async function POST(request: NextRequest) {
  const session = await getSessionOrNull();
  if (!session) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  }

  const raw = await request.text();
  if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) {
    return NextResponse.json({ error: "Payload too large" }, { status: 413 });
  }

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const event = (body as { event?: unknown } | null)?.event;
  if (typeof event !== "string" || !(CLIENT_ERROR_EVENTS as readonly string[]).includes(event)) {
    return NextResponse.json({ error: "Unknown or missing event" }, { status: 400 });
  }
  const typedEvent = event as ClientErrorEvent;

  const rawMessage = (body as { message?: unknown } | null)?.message;
  const message =
    typeof rawMessage === "string" && rawMessage.length > 0 ? rawMessage : "(no message)";

  const rawContext = (body as { context?: unknown } | null)?.context;
  const context =
    rawContext && typeof rawContext === "object" ? (rawContext as Record<string, unknown>) : {};

  await captureError({
    source: "client",
    event: typedEvent,
    severity: "error",
    error: new Error(message),
    userId: session.user.id,
    context,
  });

  return NextResponse.json({ success: true });
}
