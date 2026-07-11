import { eq } from "drizzle-orm";
import { type NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { calendarEvent } from "@/db/schema";
import { requireGroupMember, requireGroupTeacher } from "@/lib/auth-helpers";
import {
  deleteEventOccurrence,
  type EditScope,
  isValidEventColor,
  isValidEventType,
  isValidTimezone,
  MAX_DURATION_MINUTES,
  MIN_DURATION_MINUTES,
  parseAndValidateRRule,
  type UpdateEventFields,
  updateEventOccurrence,
} from "@/lib/services/calendar-service";

const VALID_SCOPES: readonly EditScope[] = ["this", "following", "all"];

async function loadEventOr404(id: string) {
  const [row] = await db.select().from(calendarEvent).where(eq(calendarEvent.id, id)).limit(1);
  return row ?? null;
}

// Every event belongs to a group — writes require at least a teacher of
// that group, mirroring the create rule.
async function requireEventWriteAccess(groupId: string) {
  return requireGroupTeacher(groupId);
}

function parseScopeAndOccurrenceStart(
  body: Record<string, unknown>,
): { error: NextResponse } | { error: null; scope: EditScope; occurrenceStart?: Date } {
  const rawScope = body.scope ?? "all";
  if (typeof rawScope !== "string" || !VALID_SCOPES.includes(rawScope as EditScope)) {
    return {
      error: NextResponse.json(
        { error: "scope must be 'this', 'following', or 'all'" },
        { status: 400 },
      ),
    };
  }
  const scope = rawScope as EditScope;

  let occurrenceStart: Date | undefined;
  if (body.occurrenceStart !== undefined) {
    if (typeof body.occurrenceStart !== "string") {
      return {
        error: NextResponse.json(
          { error: "occurrenceStart must be an ISO date string" },
          { status: 400 },
        ),
      };
    }
    occurrenceStart = new Date(body.occurrenceStart);
    if (Number.isNaN(occurrenceStart.getTime())) {
      return {
        error: NextResponse.json(
          { error: "occurrenceStart must be a valid ISO date string" },
          { status: 400 },
        ),
      };
    }
  }

  if ((scope === "this" || scope === "following") && !occurrenceStart) {
    return {
      error: NextResponse.json(
        { error: `occurrenceStart is required for scope '${scope}'` },
        { status: 400 },
      ),
    };
  }

  return { error: null, scope, occurrenceStart };
}

// Read access mirrors the calendar feed (GET /api/calendar): requires
// membership of the event's own group. Used by the edit form to pre-fill the
// full event (incl. rrule/timezone) when editing a recurring series — the
// feed never exposes the raw rrule string.
export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;

  const row = await loadEventOr404(id);
  if (!row) {
    return NextResponse.json({ error: "Calendar event not found" }, { status: 404 });
  }

  const { error } = await requireGroupMember(row.groupId);
  if (error) return error;

  return NextResponse.json(row);
}

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;

  const row = await loadEventOr404(id);
  if (!row) {
    return NextResponse.json({ error: "Calendar event not found" }, { status: 404 });
  }

  const { error } = await requireEventWriteAccess(row.groupId);
  if (error) return error;

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const scopeResult = parseScopeAndOccurrenceStart(body);
  if (scopeResult.error) return scopeResult.error;
  const { scope, occurrenceStart } = scopeResult;

  const fields: UpdateEventFields = {};
  if (typeof body.title === "string") {
    if (!body.title.trim()) {
      return NextResponse.json({ error: "title must be a non-empty string" }, { status: 400 });
    }
    fields.title = body.title.trim();
  }
  if ("description" in body) {
    fields.description = typeof body.description === "string" ? body.description : null;
  }
  if (typeof body.type === "string") {
    if (!isValidEventType(body.type)) {
      return NextResponse.json({ error: "Invalid event type" }, { status: 400 });
    }
    fields.type = body.type;
  }
  if ("location" in body) {
    fields.location = typeof body.location === "string" ? body.location : null;
  }
  if ("externalLink" in body) {
    fields.externalLink = typeof body.externalLink === "string" ? body.externalLink : null;
  }
  if ("meetingId" in body) {
    fields.meetingId = typeof body.meetingId === "string" ? body.meetingId : null;
  }
  if (typeof body.timezone === "string") {
    if (!isValidTimezone(body.timezone)) {
      return NextResponse.json({ error: "Invalid timezone" }, { status: 400 });
    }
    fields.timezone = body.timezone;
  }
  if (body.rrule !== undefined) {
    if (body.rrule !== null) {
      if (typeof body.rrule !== "string") {
        return NextResponse.json({ error: "rrule must be a string or null" }, { status: 400 });
      }
      try {
        parseAndValidateRRule(body.rrule);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return NextResponse.json({ error: message }, { status: 400 });
      }
      fields.rrule = body.rrule;
    } else {
      fields.rrule = null;
    }
  }
  if (body.color !== undefined) {
    if (typeof body.color !== "string" || !isValidEventColor(body.color)) {
      return NextResponse.json({ error: "Invalid color" }, { status: 400 });
    }
    fields.color = body.color;
  }
  if (body.durationMinutes !== undefined) {
    if (
      typeof body.durationMinutes !== "number" ||
      !Number.isInteger(body.durationMinutes) ||
      body.durationMinutes < MIN_DURATION_MINUTES ||
      body.durationMinutes > MAX_DURATION_MINUTES
    ) {
      return NextResponse.json(
        {
          error: `durationMinutes must be an integer between ${MIN_DURATION_MINUTES} and ${MAX_DURATION_MINUTES}`,
        },
        { status: 400 },
      );
    }
    fields.durationMinutes = body.durationMinutes;
  }

  if (body.start !== undefined) {
    if (typeof body.start !== "string") {
      return NextResponse.json({ error: "start must be an ISO date string" }, { status: 400 });
    }
    const startAt = new Date(body.start);
    if (Number.isNaN(startAt.getTime())) {
      return NextResponse.json({ error: "start must be a valid ISO date string" }, { status: 400 });
    }
    fields.startAt = startAt;
  }

  try {
    const result = await updateEventOccurrence({ eventId: id, scope, occurrenceStart, fields });
    return NextResponse.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: message }, { status: 400 });
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;

  const row = await loadEventOr404(id);
  if (!row) {
    return NextResponse.json({ error: "Calendar event not found" }, { status: 404 });
  }

  const { error } = await requireEventWriteAccess(row.groupId);
  if (error) return error;

  const body = ((await request.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;

  const scopeResult = parseScopeAndOccurrenceStart(body);
  if (scopeResult.error) return scopeResult.error;
  const { scope, occurrenceStart } = scopeResult;

  try {
    const result = await deleteEventOccurrence({ eventId: id, scope, occurrenceStart });
    return NextResponse.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
