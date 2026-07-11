import { type NextRequest, NextResponse } from "next/server";
import { requireGroupTeacher } from "@/lib/auth-helpers";
import {
  createEvent,
  DEFAULT_EVENT_COLOR,
  isValidEventColor,
  isValidEventType,
  isValidTimezone,
  MAX_DURATION_MINUTES,
  MIN_DURATION_MINUTES,
  parseAndValidateRRule,
} from "@/lib/services/calendar-service";

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const {
    title,
    description,
    type,
    groupId,
    start,
    durationMinutes,
    color,
    timezone,
    rrule,
    location,
    externalLink,
    meetingId,
  } = body as Record<string, unknown>;

  if (typeof title !== "string" || !title.trim()) {
    return NextResponse.json({ error: "title is required" }, { status: 400 });
  }
  if (typeof type !== "string" || !isValidEventType(type)) {
    return NextResponse.json({ error: "Invalid event type" }, { status: 400 });
  }
  // General (platform-wide) events are gone — every event must belong to a group.
  if (typeof groupId !== "string" || !groupId) {
    return NextResponse.json({ error: "groupId is required" }, { status: 400 });
  }
  if (typeof start !== "string") {
    return NextResponse.json({ error: "start is required" }, { status: 400 });
  }
  if (typeof timezone !== "string" || !isValidTimezone(timezone)) {
    return NextResponse.json({ error: "Invalid timezone" }, { status: 400 });
  }
  const resolvedDurationMinutes = durationMinutes === undefined ? 60 : durationMinutes;
  if (
    typeof resolvedDurationMinutes !== "number" ||
    !Number.isInteger(resolvedDurationMinutes) ||
    resolvedDurationMinutes < MIN_DURATION_MINUTES ||
    resolvedDurationMinutes > MAX_DURATION_MINUTES
  ) {
    return NextResponse.json(
      {
        error: `durationMinutes must be an integer between ${MIN_DURATION_MINUTES} and ${MAX_DURATION_MINUTES}`,
      },
      { status: 400 },
    );
  }
  const resolvedColor = color === undefined ? DEFAULT_EVENT_COLOR : color;
  if (typeof resolvedColor !== "string" || !isValidEventColor(resolvedColor)) {
    return NextResponse.json({ error: "Invalid color" }, { status: 400 });
  }
  if (rrule !== undefined && rrule !== null) {
    if (typeof rrule !== "string") {
      return NextResponse.json({ error: "rrule must be a string" }, { status: 400 });
    }
    try {
      parseAndValidateRRule(rrule);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return NextResponse.json({ error: message }, { status: 400 });
    }
  }

  const { error, session } = await requireGroupTeacher(groupId);
  if (error) return error;

  const startAt = new Date(start);
  if (Number.isNaN(startAt.getTime())) {
    return NextResponse.json({ error: "start must be a valid ISO date string" }, { status: 400 });
  }

  try {
    const event = await createEvent({
      groupId,
      title: title.trim(),
      description: typeof description === "string" ? description : null,
      type,
      location: typeof location === "string" ? location : null,
      externalLink: typeof externalLink === "string" ? externalLink : null,
      meetingId: typeof meetingId === "string" ? meetingId : null,
      startAt,
      durationMinutes: resolvedDurationMinutes,
      color: resolvedColor,
      timezone,
      rrule: typeof rrule === "string" ? rrule : null,
      createdById: session?.user.id ?? null,
    });
    return NextResponse.json(event, { status: 201 });
  } catch (err) {
    // createEvent only throws for client-fixable validation problems (e.g. an
    // invalid/foreign meetingId link) — same pattern as PATCH/DELETE below.
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
