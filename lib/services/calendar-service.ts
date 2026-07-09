import { and, eq, gte, inArray, isNull, or } from "drizzle-orm";
import { DateTime, IANAZone } from "luxon";
import { nanoid } from "nanoid";
import type { Options as RRuleOptions } from "rrule";
import { RRule } from "rrule";
import { db } from "@/db";
import { calendarEvent, calendarEventException, meeting } from "@/db/schema";

export type CalendarEventRow = typeof calendarEvent.$inferSelect;
export type CalendarEventExceptionRow = typeof calendarEventException.$inferSelect;

// ─── Constants ──────────────────────────────────────────────────────────────

// Hard cap on how many occurrences a single event can contribute to a single
// feed query. Protects against pathological rules (e.g. DAILY with no
// COUNT/UNTIL over a multi-year window) blowing up response size/CPU.
export const MAX_OCCURRENCES_PER_EVENT = 500;

// Any query window is clamped to at most 2 years, which combined with the
// RRule `between()` upper bound also guarantees expansion can never loop
// forever even for open-ended rules (no COUNT/UNTIL).
export const MAX_WINDOW_MS = 2 * 365 * 24 * 60 * 60 * 1000;

// Padding applied around a query window before asking rrule for candidate
// occurrences, expressed in the "floating" UTC-encoded domain (see below).
// 1 day comfortably covers every real-world UTC offset (-12..+14).
const FLOATING_PAD_MS = 24 * 60 * 60 * 1000;

export const EVENT_TYPES = [
  "mobility",
  "transnational_meeting",
  "workshop",
  "rehearsal",
  "local_workshop",
  "concert",
  "milestone",
  "preparation",
  "other",
] as const;
export type CalendarEventType = (typeof EVENT_TYPES)[number];

const ALLOWED_RRULE_FREQUENCIES = new Set([RRule.DAILY, RRule.WEEKLY, RRule.MONTHLY]);

export type EditScope = "this" | "following" | "all";

export type CalendarSource = "group_event" | "general_event";

export interface Occurrence {
  eventId: string;
  // The ORIGINAL (un-overridden) UTC start of this occurrence. Stable key
  // used to address a single occurrence for exceptions / scoped edits.
  occurrenceStart: Date;
  start: Date;
  end: Date;
  title: string;
  description: string | null;
  type: string;
  location: string | null;
  externalLink: string | null;
  meetingId: string | null;
  isAllDay: boolean;
  isRecurring: boolean;
  timezone: string;
  groupId: string | null;
  source: CalendarSource;
}

// ─── Validation helpers (shared with the API routes) ───────────────────────

export function isValidTimezone(timezone: string): boolean {
  return IANAZone.isValidZone(timezone);
}

export function isValidEventType(type: string): type is CalendarEventType {
  return (EVENT_TYPES as readonly string[]).includes(type);
}

// Parses an RRULE string (no DTSTART inside) and checks it only uses a
// FREQ we support. Throws with a human-readable message on any problem —
// callers (API routes) should catch and turn it into a 400.
export function parseAndValidateRRule(rruleString: string): Partial<RRuleOptions> {
  let options: Partial<RRuleOptions>;
  try {
    options = RRule.parseString(rruleString);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid rrule: ${message}`);
  }
  if (options.freq === undefined || options.freq === null) {
    throw new Error("rrule must include FREQ");
  }
  if (!ALLOWED_RRULE_FREQUENCIES.has(options.freq)) {
    throw new Error("rrule FREQ must be one of DAILY, WEEKLY, MONTHLY");
  }
  // The rule's actual DTSTART always comes from the event's startAt + timezone
  // (see the floating-time expansion doc comment below) — never from the rrule
  // string itself. Strip any embedded DTSTART so it can never be round-tripped
  // back into storage: previously a string starting with a "DTSTART:..." line
  // bypassed the naive `.replace(/^RRULE:/, "")` in stringifyRRuleOptions below
  // and got persisted verbatim, embedding a stale/client-supplied DTSTART.
  delete options.dtstart;
  return options;
}

function stringifyRRuleOptions(options: Partial<RRuleOptions>): string {
  // optionsToString always prefixes "RRULE:"; we store the bare rule since
  // there is no DTSTART line in it (parseString handles both forms fine).
  return RRule.optionsToString(options).replace(/^RRULE:/, "");
}

// ─── All-day date convention ────────────────────────────────────────────────
//
// All-day events are stored exactly like timed events (startAt/endAt are UTC
// instants derived from wall-clock 00:00 in the event's timezone), with an
// EXCLUSIVE end convention: `endAt` is midnight at the start of the day AFTER
// the last inclusive day. A single-day all-day event on 2026-03-10 therefore
// has startAt = 2026-03-10T00:00 (tz) and endAt = 2026-03-11T00:00 (tz) — a
// 24h span. A 3-day event 03-10..03-12 inclusive has endAt = 03-13T00:00.
// Callers pass `start`/`end` as the first/last INCLUSIVE day (any ISO string,
// only the date part is used); this helper does the floor/exclusive-end math.
export function normalizeAllDayRange(
  startISO: string,
  endISO: string,
  timezone: string,
): { startAt: Date; endAt: Date } {
  const startDate = DateTime.fromISO(startISO, { zone: timezone }).startOf("day");
  const endDate = DateTime.fromISO(endISO, { zone: timezone }).startOf("day");
  if (!startDate.isValid || !endDate.isValid) {
    throw new Error("Invalid all-day start/end date");
  }
  const startAt = startDate.toJSDate();
  const endAt = endDate.plus({ days: 1 }).toJSDate();
  if (endAt.getTime() < startAt.getTime()) {
    throw new Error("All-day end must not be before start");
  }
  return { startAt, endAt };
}

// ─── Floating-time DST-safe expansion ──────────────────────────────────────
//
// Recurrence is stored as an RRULE string + startAt/endAt (UTC instants of
// the FIRST occurrence) + an IANA timezone. To keep e.g. a weekly 19:00
// Europe/Warsaw rehearsal at 19:00 local across DST transitions, we use the
// well-known rrule "floating time" technique:
//   1. Convert startAt to wall-clock components in the event's timezone.
//   2. Build a Date whose *UTC* getters equal those wall-clock components
//      (Date.UTC(y, m, d, hh, mm)) — a "floating" instant with no real tz
//      meaning, just a vessel for the wall-clock digits — and use it as the
//      rrule dtstart. rrule itself only ever calls getUTC* on its Dates, so
//      it operates purely in wall-clock terms.
//   3. Query between(paddedFrom, paddedTo) in that same floating domain.
//   4. For each floating result, read its UTC getters back out and re-anchor
//      them in the real timezone via DateTime.fromObject({...}, {zone}) —
//      this is where DST is correctly resolved into a real UTC instant.

function wallClockToFloatingUTC(dt: DateTime): Date {
  return new Date(
    Date.UTC(dt.year, dt.month - 1, dt.day, dt.hour, dt.minute, dt.second, dt.millisecond),
  );
}

function floatingUTCToZonedInstant(floating: Date, timezone: string): DateTime {
  return DateTime.fromObject(
    {
      year: floating.getUTCFullYear(),
      month: floating.getUTCMonth() + 1,
      day: floating.getUTCDate(),
      hour: floating.getUTCHours(),
      minute: floating.getUTCMinutes(),
      second: floating.getUTCSeconds(),
      millisecond: floating.getUTCMilliseconds(),
    },
    { zone: timezone },
  );
}

function eventFirstOccurrenceFloatingDtstart(event: CalendarEventRow): Date {
  const wall = DateTime.fromJSDate(event.startAt).setZone(event.timezone);
  return wallClockToFloatingUTC(wall);
}

// Clamps [from, to) to at most MAX_WINDOW_MS. Throws if the window is
// inverted or empty.
export function clampWindow(from: Date, to: Date): { from: Date; to: Date } {
  if (!(from instanceof Date) || Number.isNaN(from.getTime())) {
    throw new Error("Invalid `from` date");
  }
  if (!(to instanceof Date) || Number.isNaN(to.getTime())) {
    throw new Error("Invalid `to` date");
  }
  if (to.getTime() <= from.getTime()) {
    throw new Error("`to` must be after `from`");
  }
  const clampedTo =
    to.getTime() - from.getTime() > MAX_WINDOW_MS ? new Date(from.getTime() + MAX_WINDOW_MS) : to;
  return { from, to: clampedTo };
}

// Computes the original (un-overridden) occurrence start instants for an
// event within [from, to). Bounded by MAX_OCCURRENCES_PER_EVENT.
function computeOriginalOccurrenceStarts(event: CalendarEventRow, from: Date, to: Date): Date[] {
  if (!event.rrule) {
    return [event.startAt];
  }

  const floatingDtstart = eventFirstOccurrenceFloatingDtstart(event);
  const parsed = parseAndValidateRRule(event.rrule);
  const rule = new RRule({ ...parsed, dtstart: floatingDtstart });

  const paddedFrom = new Date(from.getTime() - FLOATING_PAD_MS);
  const paddedTo = new Date(to.getTime() + FLOATING_PAD_MS);

  const floatingResults = rule.between(paddedFrom, paddedTo, true);
  const starts = floatingResults
    .slice(0, MAX_OCCURRENCES_PER_EVENT)
    .map((floating) => floatingUTCToZonedInstant(floating, event.timezone).toJSDate());
  // between() results are already ascending; keep a defensive sort since DST
  // fold-back can in rare cases produce a non-strictly-increasing instant.
  starts.sort((a, b) => a.getTime() - b.getTime());
  return starts;
}

function intersectsWindow(start: Date, end: Date, from: Date, to: Date): boolean {
  return start.getTime() < to.getTime() && end.getTime() > from.getTime();
}

// Expands a single event into concrete occurrences within [from, to),
// applying any exceptions (cancel / move / field overrides). `exceptions`
// must be pre-filtered to this event's id.
export function expandEventOccurrences(
  event: CalendarEventRow,
  exceptions: CalendarEventExceptionRow[],
  from: Date,
  to: Date,
): Occurrence[] {
  const { from: winFrom, to: winTo } = clampWindow(from, to);
  const exceptionsByStart = new Map(exceptions.map((e) => [e.occurrenceStart.getTime(), e]));
  const durationMs = event.endAt.getTime() - event.startAt.getTime();

  const originalStarts = computeOriginalOccurrenceStarts(event, winFrom, winTo);

  const occurrences: Occurrence[] = [];
  for (const occurrenceStart of originalStarts) {
    const exception = exceptionsByStart.get(occurrenceStart.getTime());
    if (exception?.isCancelled) continue;

    const start = exception?.newStartAt ?? occurrenceStart;
    const end = exception?.newEndAt ?? new Date(occurrenceStart.getTime() + durationMs);
    if (!intersectsWindow(start, end, winFrom, winTo)) continue;

    occurrences.push({
      eventId: event.id,
      occurrenceStart,
      start,
      end,
      title: exception?.newTitle ?? event.title,
      description: exception?.newDescription ?? event.description,
      type: event.type,
      location: exception?.newLocation ?? event.location,
      externalLink: event.externalLink,
      meetingId: event.meetingId,
      isAllDay: event.isAllDay,
      isRecurring: Boolean(event.rrule),
      timezone: event.timezone,
      groupId: event.groupId,
      source: event.groupId ? "group_event" : "general_event",
    });
    if (occurrences.length >= MAX_OCCURRENCES_PER_EVENT) break;
  }

  return occurrences;
}

// ─── Feed ───────────────────────────────────────────────────────────────────

// Fetches + expands all calendarEvents visible to a group (its own group
// events plus platform-wide general events) within [from, to). Does NOT
// include meetings — the caller (the /api/calendar route) reads those
// straight from the `meeting` table since that's a read-only cross-cutting
// concern, not owned by this service.
export async function getExpandedGroupEvents(
  groupId: string,
  from: Date,
  to: Date,
): Promise<Occurrence[]> {
  const { from: winFrom, to: winTo } = clampWindow(from, to);

  const events = await db
    .select()
    .from(calendarEvent)
    .where(or(eq(calendarEvent.groupId, groupId), isNull(calendarEvent.groupId)));

  if (events.length === 0) return [];

  const eventIds = events.map((e) => e.id);
  const exceptions = await db
    .select()
    .from(calendarEventException)
    .where(inArray(calendarEventException.eventId, eventIds));

  const exceptionsByEvent = new Map<string, CalendarEventExceptionRow[]>();
  for (const exception of exceptions) {
    const list = exceptionsByEvent.get(exception.eventId) ?? [];
    list.push(exception);
    exceptionsByEvent.set(exception.eventId, list);
  }

  // A single malformed stored rrule (e.g. hand-edited in the DB, or from a
  // future format change) must not 500 the whole feed — skip just that event
  // and keep expanding the rest.
  const occurrences = events.flatMap((event) => {
    try {
      return expandEventOccurrences(event, exceptionsByEvent.get(event.id) ?? [], winFrom, winTo);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[calendar-service] Failed to expand event ${event.id}: ${message}`);
      return [];
    }
  });
  occurrences.sort((a, b) => a.start.getTime() - b.start.getTime());
  return occurrences;
}

// ─── Create ─────────────────────────────────────────────────────────────────

export interface CreateEventInput {
  groupId: string | null;
  title: string;
  description?: string | null;
  type: string;
  location?: string | null;
  externalLink?: string | null;
  meetingId?: string | null;
  isAllDay: boolean;
  startAt: Date;
  endAt: Date;
  timezone: string;
  rrule?: string | null;
  createdById?: string | null;
}

export async function createEvent(input: CreateEventInput): Promise<CalendarEventRow> {
  if (!isValidTimezone(input.timezone)) {
    throw new Error(`Invalid timezone: ${input.timezone}`);
  }
  if (!isValidEventType(input.type)) {
    throw new Error(`Invalid event type: ${input.type}`);
  }
  if (input.endAt.getTime() < input.startAt.getTime()) {
    throw new Error("end must not be before start");
  }
  let rrule: string | null = null;
  if (input.rrule) {
    const parsed = parseAndValidateRRule(input.rrule);
    rrule = stringifyRRuleOptions(parsed);
  }
  if (input.meetingId) {
    await validateMeetingLinkOrThrow(input.meetingId, input.groupId);
  }

  const [row] = await db
    .insert(calendarEvent)
    .values({
      id: nanoid(),
      groupId: input.groupId,
      title: input.title,
      description: input.description ?? null,
      type: input.type,
      location: input.location ?? null,
      externalLink: input.externalLink ?? null,
      meetingId: input.meetingId ?? null,
      isAllDay: input.isAllDay,
      startAt: input.startAt,
      endAt: input.endAt,
      timezone: input.timezone,
      rrule,
      createdById: input.createdById ?? null,
    })
    .returning();

  return row;
}

// ─── Scoped edit/delete ─────────────────────────────────────────────────────

export interface UpdateEventFields {
  title?: string;
  description?: string | null;
  type?: string;
  location?: string | null;
  externalLink?: string | null;
  meetingId?: string | null;
  isAllDay?: boolean;
  startAt?: Date;
  endAt?: Date;
  timezone?: string;
  rrule?: string | null;
}

export interface UpdateEventResult {
  event: CalendarEventRow;
  exceptionsCleared: boolean;
  newEvent?: CalendarEventRow;
}

async function loadEventOrThrow(eventId: string): Promise<CalendarEventRow> {
  const [row] = await db.select().from(calendarEvent).where(eq(calendarEvent.id, eventId)).limit(1);
  if (!row) throw new Error("Calendar event not found");
  return row;
}

// Validates a proposed `meetingId` link before it's written: the meeting must
// exist and belong to the same group as the event (general events, groupId
// null, can never link a meeting — rejected outright). Without this, an
// invalid/foreign meetingId reaches the DB insert/update raw and surfaces as
// an unhandled FK-violation 500 instead of a clear 400.
async function validateMeetingLinkOrThrow(
  meetingId: string,
  groupId: string | null,
): Promise<void> {
  if (groupId === null) {
    throw new Error("General events cannot be linked to a meeting");
  }
  const [row] = await db
    .select({ groupId: meeting.groupId })
    .from(meeting)
    .where(eq(meeting.id, meetingId))
    .limit(1);
  if (!row) {
    throw new Error("Linked meeting not found");
  }
  if (row.groupId !== groupId) {
    throw new Error("Linked meeting must belong to the same group as the event");
  }
}

function validateUpdateFields(fields: UpdateEventFields): void {
  if (fields.timezone !== undefined && !isValidTimezone(fields.timezone)) {
    throw new Error(`Invalid timezone: ${fields.timezone}`);
  }
  if (fields.type !== undefined && !isValidEventType(fields.type)) {
    throw new Error(`Invalid event type: ${fields.type}`);
  }
  if (
    fields.startAt !== undefined &&
    fields.endAt !== undefined &&
    fields.endAt.getTime() < fields.startAt.getTime()
  ) {
    throw new Error("end must not be before start");
  }
  if (fields.rrule) {
    parseAndValidateRRule(fields.rrule);
  }
}

// Computes the floating-domain UNTIL that truncates `event`'s series to just
// before `occurrenceStart` (an original occurrence instant of that series).
function computeUntilBeforeOccurrence(event: CalendarEventRow, occurrenceStart: Date): Date {
  const wall = DateTime.fromJSDate(occurrenceStart).setZone(event.timezone);
  const floating = wallClockToFloatingUTC(wall);
  // 1s margin is safe: DAILY/WEEKLY/MONTHLY occurrences are always spaced at
  // least ~1 day apart, so this never clips the occurrence before the split.
  return new Date(floating.getTime() - 1000);
}

function truncatedRRule(rrule: string, until: Date): string {
  const parsed = parseAndValidateRRule(rrule);
  const truncated: Partial<RRuleOptions> = { ...parsed, until };
  truncated.count = null;
  return stringifyRRuleOptions(truncated);
}

// Guards scope 'this'/'following' edits and deletes against a client-supplied
// occurrenceStart that doesn't correspond to any real occurrence of the
// event (typo, stale cache, tampering). Computes candidate occurrences in a
// tight window around the supplied instant and requires an exact match —
// occurrences are never closer together than a day (DAILY is the shortest
// allowed FREQ), so a +/-1 day window is always enough regardless of FREQ.
function validateOccurrenceStart(event: CalendarEventRow, occurrenceStart: Date): void {
  if (!event.rrule) {
    if (occurrenceStart.getTime() !== event.startAt.getTime()) {
      throw new Error("occurrenceStart does not match this event's start");
    }
    return;
  }
  const windowFrom = new Date(occurrenceStart.getTime() - FLOATING_PAD_MS);
  const windowTo = new Date(occurrenceStart.getTime() + FLOATING_PAD_MS);
  const candidates = computeOriginalOccurrenceStarts(event, windowFrom, windowTo);
  const isRealOccurrence = candidates.some((c) => c.getTime() === occurrenceStart.getTime());
  if (!isRealOccurrence) {
    throw new Error("occurrenceStart does not match any actual occurrence of this event");
  }
}

// scope 'this': upserts a single-occurrence exception with the override
// fields (does not touch the series row).
async function updateThis(
  event: CalendarEventRow,
  occurrenceStart: Date,
  fields: UpdateEventFields,
): Promise<UpdateEventResult> {
  await db
    .insert(calendarEventException)
    .values({
      id: nanoid(),
      eventId: event.id,
      occurrenceStart,
      isCancelled: false,
      newStartAt: fields.startAt ?? null,
      newEndAt: fields.endAt ?? null,
      newTitle: fields.title ?? null,
      newDescription: fields.description ?? null,
      newLocation: fields.location ?? null,
    })
    .onConflictDoUpdate({
      target: [calendarEventException.eventId, calendarEventException.occurrenceStart],
      set: {
        isCancelled: false,
        newStartAt: fields.startAt ?? null,
        newEndAt: fields.endAt ?? null,
        newTitle: fields.title ?? null,
        newDescription: fields.description ?? null,
        newLocation: fields.location ?? null,
      },
    });

  return { event, exceptionsCleared: false };
}

// scope 'following': truncates the old series with UNTIL just before the
// split occurrence, and creates a brand-new series starting at the split
// carrying the updated fields. Exceptions for occurrences >= the split are
// moved onto the new series unchanged (per spec: "adjusting nothing else").
async function updateFollowing(
  event: CalendarEventRow,
  occurrenceStart: Date,
  fields: UpdateEventFields,
): Promise<UpdateEventResult> {
  // Non-recurring: 'following' on the only occurrence == editing the whole
  // (single-occurrence) "series" in place. Mirrors the delete-path special
  // case just below in `deleteEventOccurrence`. Without this, the insert
  // further down would run unconditionally and duplicate the event even
  // though there is no series to split.
  if (!event.rrule) {
    return updateAll(event, fields);
  }

  if (fields.meetingId) {
    await validateMeetingLinkOrThrow(fields.meetingId, event.groupId);
  }

  const durationMs = event.endAt.getTime() - event.startAt.getTime();
  const newStartAt = fields.startAt ?? occurrenceStart;
  const newEndAt = fields.endAt ?? new Date(newStartAt.getTime() + durationMs);
  const newTimezone = fields.timezone ?? event.timezone;
  const newRrule = fields.rrule !== undefined ? fields.rrule : event.rrule;

  return db.transaction(async (tx) => {
    // Truncate the old series (only meaningful if it was recurring).
    if (event.rrule) {
      const until = computeUntilBeforeOccurrence(event, occurrenceStart);
      const truncated = truncatedRRule(event.rrule, until);
      await tx
        .update(calendarEvent)
        .set({ rrule: truncated, updatedAt: new Date() })
        .where(eq(calendarEvent.id, event.id));
    }

    const [newEvent] = await tx
      .insert(calendarEvent)
      .values({
        id: nanoid(),
        groupId: event.groupId,
        title: fields.title ?? event.title,
        description: fields.description !== undefined ? fields.description : event.description,
        type: fields.type ?? event.type,
        location: fields.location !== undefined ? fields.location : event.location,
        externalLink: fields.externalLink !== undefined ? fields.externalLink : event.externalLink,
        meetingId: fields.meetingId !== undefined ? fields.meetingId : event.meetingId,
        isAllDay: fields.isAllDay ?? event.isAllDay,
        startAt: newStartAt,
        endAt: newEndAt,
        timezone: newTimezone,
        rrule: newRrule ? stringifyRRuleOptions(parseAndValidateRRule(newRrule)) : null,
        createdById: event.createdById,
      })
      .returning();

    await tx
      .update(calendarEventException)
      .set({ eventId: newEvent.id })
      .where(
        and(
          eq(calendarEventException.eventId, event.id),
          gte(calendarEventException.occurrenceStart, occurrenceStart),
        ),
      );

    const [refreshedOld] = await tx
      .select()
      .from(calendarEvent)
      .where(eq(calendarEvent.id, event.id))
      .limit(1);

    return { event: refreshedOld ?? event, exceptionsCleared: false, newEvent };
  });
}

// scope 'all': updates the series row directly. If the schedule itself
// changes (startAt/rrule/timezone present in the patch), existing exceptions
// are dropped — their occurrenceStart keys are no longer guaranteed to line
// up with the new pattern, and reconciling them is out of scope for Phase 1.
// This is reported back as `exceptionsCleared: true` so the API/UI can warn.
async function updateAll(
  event: CalendarEventRow,
  fields: UpdateEventFields,
): Promise<UpdateEventResult> {
  if (fields.meetingId) {
    await validateMeetingLinkOrThrow(fields.meetingId, event.groupId);
  }

  const scheduleChanged =
    fields.startAt !== undefined || fields.rrule !== undefined || fields.timezone !== undefined;

  const updateData: Record<string, unknown> = { updatedAt: new Date() };
  if (fields.title !== undefined) updateData.title = fields.title;
  if (fields.description !== undefined) updateData.description = fields.description;
  if (fields.type !== undefined) updateData.type = fields.type;
  if (fields.location !== undefined) updateData.location = fields.location;
  if (fields.externalLink !== undefined) updateData.externalLink = fields.externalLink;
  if (fields.meetingId !== undefined) updateData.meetingId = fields.meetingId;
  if (fields.isAllDay !== undefined) updateData.isAllDay = fields.isAllDay;
  if (fields.startAt !== undefined) updateData.startAt = fields.startAt;
  if (fields.endAt !== undefined) updateData.endAt = fields.endAt;
  if (fields.timezone !== undefined) updateData.timezone = fields.timezone;
  if (fields.rrule !== undefined) {
    updateData.rrule = fields.rrule
      ? stringifyRRuleOptions(parseAndValidateRRule(fields.rrule))
      : null;
  }

  return db.transaction(async (tx) => {
    const [updated] = await tx
      .update(calendarEvent)
      .set(updateData)
      .where(eq(calendarEvent.id, event.id))
      .returning();

    if (scheduleChanged) {
      await tx.delete(calendarEventException).where(eq(calendarEventException.eventId, event.id));
    }

    return { event: updated, exceptionsCleared: scheduleChanged };
  });
}

export async function updateEventOccurrence(params: {
  eventId: string;
  scope: EditScope;
  occurrenceStart?: Date;
  fields: UpdateEventFields;
}): Promise<UpdateEventResult> {
  const { eventId, scope, occurrenceStart, fields } = params;
  validateUpdateFields(fields);
  const event = await loadEventOrThrow(eventId);

  if (scope === "this") {
    if (!occurrenceStart) throw new Error("occurrenceStart is required for scope 'this'");
    validateOccurrenceStart(event, occurrenceStart);
    return updateThis(event, occurrenceStart, fields);
  }
  if (scope === "following") {
    if (!occurrenceStart) throw new Error("occurrenceStart is required for scope 'following'");
    validateOccurrenceStart(event, occurrenceStart);
    return updateFollowing(event, occurrenceStart, fields);
  }
  return updateAll(event, fields);
}

export interface DeleteEventResult {
  deletedEventId: string | null;
  cancelledOccurrence: boolean;
}

export async function deleteEventOccurrence(params: {
  eventId: string;
  scope: EditScope;
  occurrenceStart?: Date;
}): Promise<DeleteEventResult> {
  const { eventId, scope, occurrenceStart } = params;
  const event = await loadEventOrThrow(eventId);

  if (scope === "this") {
    if (!occurrenceStart) throw new Error("occurrenceStart is required for scope 'this'");
    validateOccurrenceStart(event, occurrenceStart);
    await db
      .insert(calendarEventException)
      .values({
        id: nanoid(),
        eventId: event.id,
        occurrenceStart,
        isCancelled: true,
      })
      .onConflictDoUpdate({
        target: [calendarEventException.eventId, calendarEventException.occurrenceStart],
        set: { isCancelled: true },
      });
    return { deletedEventId: null, cancelledOccurrence: true };
  }

  if (scope === "following") {
    if (!occurrenceStart) throw new Error("occurrenceStart is required for scope 'following'");
    validateOccurrenceStart(event, occurrenceStart);
    await db.transaction(async (tx) => {
      if (event.rrule) {
        const until = computeUntilBeforeOccurrence(event, occurrenceStart);
        const truncated = truncatedRRule(event.rrule, until);
        await tx
          .update(calendarEvent)
          .set({ rrule: truncated, updatedAt: new Date() })
          .where(eq(calendarEvent.id, event.id));
      } else {
        // Non-recurring: 'following' on the only occurrence == deleting it.
        await tx.delete(calendarEvent).where(eq(calendarEvent.id, event.id));
      }
      // Orphaned future exceptions no longer correspond to any occurrence
      // the truncated series can produce — clean them up.
      await tx
        .delete(calendarEventException)
        .where(
          and(
            eq(calendarEventException.eventId, event.id),
            gte(calendarEventException.occurrenceStart, occurrenceStart),
          ),
        );
    });
    return { deletedEventId: event.rrule ? null : event.id, cancelledOccurrence: false };
  }

  // scope 'all'
  await db.delete(calendarEvent).where(eq(calendarEvent.id, event.id));
  return { deletedEventId: event.id, cancelledOccurrence: false };
}
