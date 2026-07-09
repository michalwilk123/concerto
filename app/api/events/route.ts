import { type NextRequest, NextResponse } from "next/server";
import { requireAdmin, requireGroupTeacher } from "@/lib/auth-helpers";
import {
  createEvent,
  isValidEventType,
  isValidTimezone,
  normalizeAllDayRange,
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
    groupId = null,
    isAllDay = false,
    start,
    end,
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
  if (groupId !== null && typeof groupId !== "string") {
    return NextResponse.json({ error: "groupId must be a string or null" }, { status: 400 });
  }
  if (typeof start !== "string" || typeof end !== "string") {
    return NextResponse.json({ error: "start and end are required" }, { status: 400 });
  }
  if (typeof timezone !== "string" || !isValidTimezone(timezone)) {
    return NextResponse.json({ error: "Invalid timezone" }, { status: 400 });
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

  // Permission: platform-wide (general) events require a global admin;
  // group events require at least a teacher of that group.
  const { error, session } =
    groupId === null ? await requireAdmin() : await requireGroupTeacher(groupId);
  if (error) return error;

  let startAt: Date;
  let endAt: Date;
  try {
    if (isAllDay) {
      ({ startAt, endAt } = normalizeAllDayRange(start, end, timezone));
    } else {
      startAt = new Date(start);
      endAt = new Date(end);
      if (Number.isNaN(startAt.getTime()) || Number.isNaN(endAt.getTime())) {
        throw new Error("start/end must be valid ISO date strings");
      }
      if (endAt.getTime() < startAt.getTime()) {
        throw new Error("end must not be before start");
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: message }, { status: 400 });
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
      isAllDay: Boolean(isAllDay),
      startAt,
      endAt,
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
