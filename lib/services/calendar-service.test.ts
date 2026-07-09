import { test } from "bun:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { DateTime } from "luxon";
import { db } from "@/db";
import { calendarEvent, calendarEventException } from "@/db/schema";
import {
  type CalendarEventExceptionRow,
  type CalendarEventRow,
  clampWindow,
  createEvent,
  deleteEventOccurrence,
  expandEventOccurrences,
  getExpandedGroupEvents,
  MAX_OCCURRENCES_PER_EVENT,
  MAX_WINDOW_MS,
  normalizeAllDayRange,
  updateEventOccurrence,
} from "./calendar-service";

function uniqueId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function makeEvent(overrides: Partial<CalendarEventRow> = {}): CalendarEventRow {
  const now = new Date();
  return {
    id: overrides.id ?? uniqueId("evt"),
    groupId: overrides.groupId ?? null,
    title: overrides.title ?? "Test Event",
    description: overrides.description ?? null,
    type: overrides.type ?? "other",
    location: overrides.location ?? null,
    externalLink: overrides.externalLink ?? null,
    meetingId: overrides.meetingId ?? null,
    isAllDay: overrides.isAllDay ?? false,
    startAt: overrides.startAt ?? new Date("2026-01-01T10:00:00Z"),
    endAt: overrides.endAt ?? new Date("2026-01-01T11:00:00Z"),
    timezone: overrides.timezone ?? "UTC",
    rrule: overrides.rrule ?? null,
    createdById: overrides.createdById ?? null,
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
  };
}

function makeException(
  eventId: string,
  occurrenceStart: Date,
  overrides: Partial<CalendarEventExceptionRow> = {},
): CalendarEventExceptionRow {
  return {
    id: overrides.id ?? uniqueId("exc"),
    eventId,
    occurrenceStart,
    isCancelled: overrides.isCancelled ?? false,
    newStartAt: overrides.newStartAt ?? null,
    newEndAt: overrides.newEndAt ?? null,
    newTitle: overrides.newTitle ?? null,
    newDescription: overrides.newDescription ?? null,
    newLocation: overrides.newLocation ?? null,
    createdAt: overrides.createdAt ?? new Date(),
  };
}

// ─── Pure expansion: basic frequencies ─────────────────────────────────────

test("expandEventOccurrences: daily expansion", () => {
  const event = makeEvent({
    startAt: new Date("2026-01-01T10:00:00Z"),
    endAt: new Date("2026-01-01T10:30:00Z"),
    timezone: "UTC",
    rrule: "FREQ=DAILY",
  });
  const occs = expandEventOccurrences(
    event,
    [],
    new Date("2026-01-01T00:00:00Z"),
    new Date("2026-01-06T00:00:00Z"),
  );
  assert.equal(occs.length, 5);
  assert.deepEqual(
    occs.map((o) => o.start.toISOString().slice(0, 10)),
    ["2026-01-01", "2026-01-02", "2026-01-03", "2026-01-04", "2026-01-05"],
  );
});

test("expandEventOccurrences: weekly with BYDAY expansion", () => {
  const event = makeEvent({
    startAt: new Date("2026-01-01T10:00:00Z"), // any date; BYDAY normalizes
    endAt: new Date("2026-01-01T11:00:00Z"),
    timezone: "UTC",
    rrule: "FREQ=WEEKLY;BYDAY=MO,WE,FR",
  });
  const occs = expandEventOccurrences(
    event,
    [],
    new Date("2026-01-01T00:00:00Z"),
    new Date("2026-01-15T00:00:00Z"),
  );
  // Jan 2026: Mon/Wed/Fri in [Jan1, Jan15) -> Jan 2,5,7,9,12,14 (Jan1 is a Thursday)
  const days = occs.map((o) => o.start.getUTCDay());
  assert.ok(days.every((d) => d === 1 || d === 3 || d === 5));
  assert.ok(occs.length > 0);
});

test("expandEventOccurrences: monthly expansion", () => {
  const event = makeEvent({
    startAt: new Date("2026-01-15T10:00:00Z"),
    endAt: new Date("2026-01-15T11:00:00Z"),
    timezone: "UTC",
    rrule: "FREQ=MONTHLY",
  });
  const occs = expandEventOccurrences(
    event,
    [],
    new Date("2026-01-01T00:00:00Z"),
    new Date("2026-05-01T00:00:00Z"),
  );
  assert.deepEqual(
    occs.map((o) => o.start.toISOString().slice(0, 10)),
    ["2026-01-15", "2026-02-15", "2026-03-15", "2026-04-15"],
  );
});

test("expandEventOccurrences: COUNT limits total occurrences regardless of window", () => {
  const event = makeEvent({
    startAt: new Date("2026-01-01T10:00:00Z"),
    endAt: new Date("2026-01-01T10:30:00Z"),
    timezone: "UTC",
    rrule: "FREQ=DAILY;COUNT=3",
  });
  const occs = expandEventOccurrences(
    event,
    [],
    new Date("2026-01-01T00:00:00Z"),
    new Date("2026-06-01T00:00:00Z"),
  );
  assert.equal(occs.length, 3);
});

test("expandEventOccurrences: UNTIL limits occurrences", () => {
  const event = makeEvent({
    startAt: new Date("2026-01-01T10:00:00Z"),
    endAt: new Date("2026-01-01T10:30:00Z"),
    timezone: "UTC",
    rrule: "FREQ=DAILY;UNTIL=20260104T100000",
  });
  const occs = expandEventOccurrences(
    event,
    [],
    new Date("2026-01-01T00:00:00Z"),
    new Date("2026-06-01T00:00:00Z"),
  );
  assert.deepEqual(
    occs.map((o) => o.start.toISOString().slice(0, 10)),
    ["2026-01-01", "2026-01-02", "2026-01-03", "2026-01-04"],
  );
});

test("expandEventOccurrences: never-ending rule (no COUNT/UNTIL) stays bounded and finite", () => {
  const event = makeEvent({
    startAt: new Date("2020-01-01T10:00:00Z"),
    endAt: new Date("2020-01-01T10:30:00Z"),
    timezone: "UTC",
    rrule: "FREQ=DAILY",
  });
  const from = new Date("2026-01-01T00:00:00Z");
  const to = new Date("2026-01-11T00:00:00Z");
  const start = Date.now();
  const occs = expandEventOccurrences(event, [], from, to);
  const elapsedMs = Date.now() - start;
  assert.equal(occs.length, 10);
  assert.ok(elapsedMs < 5000, "expansion of an unbounded rule must not hang");
});

// ─── DST safety ─────────────────────────────────────────────────────────────

test("DST: weekly WE 19:00 Europe/Warsaw stays at 19:00 local across spring-forward and fall-back 2026", () => {
  const event = makeEvent({
    startAt: DateTime.fromObject(
      { year: 2026, month: 1, day: 1, hour: 19 },
      { zone: "Europe/Warsaw" },
    ).toJSDate(),
    endAt: DateTime.fromObject(
      { year: 2026, month: 1, day: 1, hour: 20 },
      { zone: "Europe/Warsaw" },
    ).toJSDate(),
    timezone: "Europe/Warsaw",
    rrule: "FREQ=WEEKLY;BYDAY=WE",
  });
  const occs = expandEventOccurrences(
    event,
    [],
    new Date("2026-01-01T00:00:00Z"),
    new Date("2026-12-01T00:00:00Z"),
  );
  assert.ok(occs.length > 40);

  // Invariant: every single occurrence is 19:00 in Europe/Warsaw, regardless
  // of which side of a DST transition it falls on.
  for (const occ of occs) {
    const warsawTime = DateTime.fromJSDate(occ.start, { zone: "utc" }).setZone("Europe/Warsaw");
    assert.equal(
      warsawTime.hour,
      19,
      `occurrence ${occ.start.toISOString()} must be 19:00 in Warsaw`,
    );
    assert.equal(warsawTime.minute, 0);
  }

  const springForward = new Date("2026-03-29T00:00:00Z");
  const fallBack = new Date("2026-10-25T00:00:00Z");

  const beforeSpring = occs.filter((o) => o.start.getTime() < springForward.getTime());
  const afterSpring = occs.filter(
    (o) => o.start.getTime() >= springForward.getTime() && o.start.getTime() < fallBack.getTime(),
  );
  const afterFall = occs.filter((o) => o.start.getTime() >= fallBack.getTime());
  assert.ok(beforeSpring.length > 0 && afterSpring.length > 0 && afterFall.length > 0);

  const expectedWinterUtcHour = DateTime.fromObject(
    { year: 2026, month: 1, day: 1, hour: 19 },
    { zone: "Europe/Warsaw" },
  ).toUTC().hour;
  const expectedSummerUtcHour = DateTime.fromObject(
    { year: 2026, month: 7, day: 1, hour: 19 },
    { zone: "Europe/Warsaw" },
  ).toUTC().hour;
  assert.notEqual(
    expectedWinterUtcHour,
    expectedSummerUtcHour,
    "sanity: Warsaw DST actually shifts the UTC hour",
  );

  for (const occ of beforeSpring) {
    assert.equal(occ.start.getUTCHours(), expectedWinterUtcHour);
  }
  for (const occ of afterSpring) {
    assert.equal(occ.start.getUTCHours(), expectedSummerUtcHour);
  }
  for (const occ of afterFall) {
    assert.equal(occ.start.getUTCHours(), expectedWinterUtcHour);
  }
});

// ─── Exceptions ─────────────────────────────────────────────────────────────

test("expandEventOccurrences: cancelled exception removes the occurrence", () => {
  const event = makeEvent({
    startAt: new Date("2026-01-01T10:00:00Z"),
    endAt: new Date("2026-01-01T10:30:00Z"),
    timezone: "UTC",
    rrule: "FREQ=DAILY;COUNT=5",
  });
  const cancelledStart = new Date("2026-01-03T10:00:00Z");
  const exceptions = [makeException(event.id, cancelledStart, { isCancelled: true })];
  const occs = expandEventOccurrences(
    event,
    exceptions,
    new Date("2026-01-01T00:00:00Z"),
    new Date("2026-01-10T00:00:00Z"),
  );
  assert.equal(occs.length, 4);
  assert.ok(!occs.some((o) => o.start.getTime() === cancelledStart.getTime()));
});

test("expandEventOccurrences: moved exception overrides start/end", () => {
  const event = makeEvent({
    startAt: new Date("2026-01-01T10:00:00Z"),
    endAt: new Date("2026-01-01T10:30:00Z"),
    timezone: "UTC",
    rrule: "FREQ=DAILY;COUNT=5",
  });
  const originalStart = new Date("2026-01-03T10:00:00Z");
  const movedStart = new Date("2026-01-03T15:00:00Z");
  const movedEnd = new Date("2026-01-03T16:00:00Z");
  const exceptions = [
    makeException(event.id, originalStart, { newStartAt: movedStart, newEndAt: movedEnd }),
  ];
  const occs = expandEventOccurrences(
    event,
    exceptions,
    new Date("2026-01-01T00:00:00Z"),
    new Date("2026-01-10T00:00:00Z"),
  );
  const moved = occs.find((o) => o.occurrenceStart.getTime() === originalStart.getTime());
  assert.ok(moved);
  assert.equal(moved.start.getTime(), movedStart.getTime());
  assert.equal(moved.end.getTime(), movedEnd.getTime());
  // occurrenceStart (the stable key) must remain the ORIGINAL start.
  assert.equal(moved.occurrenceStart.getTime(), originalStart.getTime());
});

test("expandEventOccurrences: exception overrides title/description/location only", () => {
  const event = makeEvent({
    startAt: new Date("2026-01-01T10:00:00Z"),
    endAt: new Date("2026-01-01T10:30:00Z"),
    timezone: "UTC",
    rrule: "FREQ=DAILY;COUNT=3",
    title: "Original title",
  });
  const target = new Date("2026-01-02T10:00:00Z");
  const exceptions = [makeException(event.id, target, { newTitle: "Overridden title" })];
  const occs = expandEventOccurrences(
    event,
    exceptions,
    new Date("2026-01-01T00:00:00Z"),
    new Date("2026-01-10T00:00:00Z"),
  );
  const overridden = occs.find((o) => o.occurrenceStart.getTime() === target.getTime());
  const untouched = occs.find((o) => o.occurrenceStart.getTime() !== target.getTime());
  assert.equal(overridden?.title, "Overridden title");
  assert.equal(untouched?.title, "Original title");
});

// ─── Non-recurring, multi-day, all-day, window intersection ───────────────

test("expandEventOccurrences: non-recurring single occurrence", () => {
  const event = makeEvent({
    startAt: new Date("2026-02-01T10:00:00Z"),
    endAt: new Date("2026-02-01T11:00:00Z"),
    timezone: "UTC",
    rrule: null,
  });
  const occs = expandEventOccurrences(
    event,
    [],
    new Date("2026-01-01T00:00:00Z"),
    new Date("2026-03-01T00:00:00Z"),
  );
  assert.equal(occs.length, 1);
  assert.equal(occs[0].isRecurring, false);
});

test("normalizeAllDayRange + expansion: multi-day all-day event uses exclusive end", () => {
  const { startAt, endAt } = normalizeAllDayRange("2026-03-10", "2026-03-12", "Europe/Warsaw");
  // 3 inclusive days (10th, 11th, 12th) -> exclusive end is the 13th.
  const startWarsaw = DateTime.fromJSDate(startAt, { zone: "utc" }).setZone("Europe/Warsaw");
  const endWarsaw = DateTime.fromJSDate(endAt, { zone: "utc" }).setZone("Europe/Warsaw");
  assert.equal(startWarsaw.toISODate(), "2026-03-10");
  assert.equal(startWarsaw.hour, 0);
  assert.equal(endWarsaw.toISODate(), "2026-03-13");
  assert.equal(endWarsaw.hour, 0);

  const event = makeEvent({
    startAt,
    endAt,
    timezone: "Europe/Warsaw",
    isAllDay: true,
    rrule: null,
  });
  const occs = expandEventOccurrences(
    event,
    [],
    new Date("2026-01-01T00:00:00Z"),
    new Date("2026-04-01T00:00:00Z"),
  );
  assert.equal(occs.length, 1);
  assert.equal(occs[0].isAllDay, true);
  assert.equal(occs[0].end.getTime() - occs[0].start.getTime(), 3 * 24 * 60 * 60 * 1000);
});

test("expandEventOccurrences: window intersection includes an event starting before `from` but ending inside", () => {
  const event = makeEvent({
    startAt: new Date("2026-01-01T00:00:00Z"),
    endAt: new Date("2026-01-10T00:00:00Z"), // 9-day span
    timezone: "UTC",
    rrule: null,
  });
  const occs = expandEventOccurrences(
    event,
    [],
    new Date("2026-01-05T00:00:00Z"),
    new Date("2026-01-20T00:00:00Z"),
  );
  assert.equal(
    occs.length,
    1,
    "event overlapping the window must be included even though it starts earlier",
  );
});

test("expandEventOccurrences: event entirely outside the window is excluded", () => {
  const event = makeEvent({
    startAt: new Date("2026-01-01T00:00:00Z"),
    endAt: new Date("2026-01-02T00:00:00Z"),
    timezone: "UTC",
    rrule: null,
  });
  const occs = expandEventOccurrences(
    event,
    [],
    new Date("2026-02-01T00:00:00Z"),
    new Date("2026-03-01T00:00:00Z"),
  );
  assert.equal(occs.length, 0);
});

// ─── Caps ───────────────────────────────────────────────────────────────────

test("clampWindow: clamps windows longer than 2 years", () => {
  const from = new Date("2026-01-01T00:00:00Z");
  const to = new Date("2030-01-01T00:00:00Z"); // 4 years
  const { to: clampedTo } = clampWindow(from, to);
  assert.equal(clampedTo.getTime() - from.getTime(), MAX_WINDOW_MS);
});

test("clampWindow: throws when to <= from", () => {
  const from = new Date("2026-01-01T00:00:00Z");
  assert.throws(() => clampWindow(from, from));
  assert.throws(() => clampWindow(from, new Date("2025-01-01T00:00:00Z")));
});

test("expandEventOccurrences: caps occurrences at MAX_OCCURRENCES_PER_EVENT even over a 2-year window", () => {
  const event = makeEvent({
    startAt: new Date("2026-01-01T00:00:00Z"),
    endAt: new Date("2026-01-01T00:30:00Z"),
    timezone: "UTC",
    rrule: "FREQ=DAILY", // ~730 occurrences over 2 years, well above the cap
  });
  const from = new Date("2026-01-01T00:00:00Z");
  const to = new Date("2028-01-01T00:00:00Z"); // exactly 2 years, within clamp
  const occs = expandEventOccurrences(event, [], from, to);
  assert.ok(occs.length <= MAX_OCCURRENCES_PER_EVENT);
  assert.equal(occs.length, MAX_OCCURRENCES_PER_EVENT);
});

// ─── DB-backed: create, edit scopes, delete scopes ─────────────────────────

async function cleanupEvent(id: string): Promise<void> {
  await db.delete(calendarEvent).where(eq(calendarEvent.id, id));
}

test("createEvent: validates timezone, type, and rrule", async () => {
  await assert.rejects(() =>
    createEvent({
      groupId: null,
      title: "Bad tz",
      type: "other",
      isAllDay: false,
      startAt: new Date(),
      endAt: new Date(Date.now() + 1000),
      timezone: "Not/AZone",
    }),
  );
  await assert.rejects(() =>
    createEvent({
      groupId: null,
      title: "Bad type",
      type: "not-a-real-type",
      isAllDay: false,
      startAt: new Date(),
      endAt: new Date(Date.now() + 1000),
      timezone: "UTC",
    }),
  );
  await assert.rejects(() =>
    createEvent({
      groupId: null,
      title: "Bad freq",
      type: "other",
      isAllDay: false,
      startAt: new Date(),
      endAt: new Date(Date.now() + 1000),
      timezone: "UTC",
      rrule: "FREQ=HOURLY",
    }),
  );
});

test("createEvent: persists a recurring general event", async () => {
  const row = await createEvent({
    groupId: null,
    title: "Weekly rehearsal",
    type: "rehearsal",
    isAllDay: false,
    startAt: new Date("2026-01-07T18:00:00Z"),
    endAt: new Date("2026-01-07T19:00:00Z"),
    timezone: "Europe/Warsaw",
    rrule: "FREQ=WEEKLY;BYDAY=WE",
  });
  try {
    assert.ok(row.id);
    assert.equal(row.title, "Weekly rehearsal");
    assert.equal(row.rrule, "FREQ=WEEKLY;BYDAY=WE");
  } finally {
    await cleanupEvent(row.id);
  }
});

test("edit scope 'this': creates an exception without touching the series", async () => {
  const event = await createEvent({
    groupId: null,
    title: "Series",
    type: "other",
    isAllDay: false,
    startAt: new Date("2026-01-01T10:00:00Z"),
    endAt: new Date("2026-01-01T10:30:00Z"),
    timezone: "UTC",
    rrule: "FREQ=DAILY;COUNT=5",
  });
  try {
    const targetOccurrence = new Date("2026-01-03T10:00:00Z");
    const result = await updateEventOccurrence({
      eventId: event.id,
      scope: "this",
      occurrenceStart: targetOccurrence,
      fields: { title: "Special day" },
    });
    assert.equal(result.exceptionsCleared, false);
    assert.equal(
      result.event.rrule,
      "FREQ=DAILY;COUNT=5",
      "series row must be untouched by scope 'this'",
    );

    const exceptions = await db
      .select()
      .from(calendarEventException)
      .where(eq(calendarEventException.eventId, event.id));
    assert.equal(exceptions.length, 1);
    assert.equal(exceptions[0].newTitle, "Special day");

    const occs = expandEventOccurrences(
      result.event,
      exceptions,
      new Date("2026-01-01T00:00:00Z"),
      new Date("2026-01-10T00:00:00Z"),
    );
    const special = occs.find((o) => o.occurrenceStart.getTime() === targetOccurrence.getTime());
    assert.equal(special?.title, "Special day");
  } finally {
    await cleanupEvent(event.id);
  }
});

test("delete scope 'this': cancels a single occurrence via an exception", async () => {
  const event = await createEvent({
    groupId: null,
    title: "Series",
    type: "other",
    isAllDay: false,
    startAt: new Date("2026-01-01T10:00:00Z"),
    endAt: new Date("2026-01-01T10:30:00Z"),
    timezone: "UTC",
    rrule: "FREQ=DAILY;COUNT=5",
  });
  try {
    const targetOccurrence = new Date("2026-01-03T10:00:00Z");
    const result = await deleteEventOccurrence({
      eventId: event.id,
      scope: "this",
      occurrenceStart: targetOccurrence,
    });
    assert.equal(result.cancelledOccurrence, true);
    assert.equal(result.deletedEventId, null);

    const exceptions = await db
      .select()
      .from(calendarEventException)
      .where(eq(calendarEventException.eventId, event.id));
    assert.equal(exceptions.length, 1);
    assert.equal(exceptions[0].isCancelled, true);

    const occs = expandEventOccurrences(
      event,
      exceptions,
      new Date("2026-01-01T00:00:00Z"),
      new Date("2026-01-10T00:00:00Z"),
    );
    assert.equal(occs.length, 4);
    assert.ok(!occs.some((o) => o.occurrenceStart.getTime() === targetOccurrence.getTime()));
  } finally {
    await cleanupEvent(event.id);
  }
});

test("edit scope 'all': updates the row and preserves exceptions when the schedule is untouched", async () => {
  const event = await createEvent({
    groupId: null,
    title: "Series",
    type: "other",
    isAllDay: false,
    startAt: new Date("2026-01-01T10:00:00Z"),
    endAt: new Date("2026-01-01T10:30:00Z"),
    timezone: "UTC",
    rrule: "FREQ=DAILY;COUNT=5",
  });
  try {
    await updateEventOccurrence({
      eventId: event.id,
      scope: "this",
      occurrenceStart: new Date("2026-01-02T10:00:00Z"),
      fields: { title: "Overridden" },
    });

    const result = await updateEventOccurrence({
      eventId: event.id,
      scope: "all",
      fields: { title: "Renamed series", description: "New description" },
    });
    assert.equal(result.exceptionsCleared, false);
    assert.equal(result.event.title, "Renamed series");
    assert.equal(result.event.description, "New description");

    const exceptions = await db
      .select()
      .from(calendarEventException)
      .where(eq(calendarEventException.eventId, event.id));
    assert.equal(exceptions.length, 1, "non-schedule edits must not clear exceptions");
  } finally {
    await cleanupEvent(event.id);
  }
});

test("edit scope 'all': clears exceptions and reports exceptionsCleared when the schedule changes", async () => {
  const event = await createEvent({
    groupId: null,
    title: "Series",
    type: "other",
    isAllDay: false,
    startAt: new Date("2026-01-01T10:00:00Z"),
    endAt: new Date("2026-01-01T10:30:00Z"),
    timezone: "UTC",
    rrule: "FREQ=DAILY;COUNT=5",
  });
  try {
    await updateEventOccurrence({
      eventId: event.id,
      scope: "this",
      occurrenceStart: new Date("2026-01-02T10:00:00Z"),
      fields: { title: "Overridden" },
    });

    const result = await updateEventOccurrence({
      eventId: event.id,
      scope: "all",
      fields: { rrule: "FREQ=DAILY;COUNT=10" },
    });
    assert.equal(result.exceptionsCleared, true);
    assert.equal(result.event.rrule, "FREQ=DAILY;COUNT=10");

    const exceptions = await db
      .select()
      .from(calendarEventException)
      .where(eq(calendarEventException.eventId, event.id));
    assert.equal(exceptions.length, 0, "schedule-changing edits must clear existing exceptions");
  } finally {
    await cleanupEvent(event.id);
  }
});

test("edit scope 'following': splits the series and redistributes exceptions", async () => {
  const event = await createEvent({
    groupId: null,
    title: "Series",
    type: "other",
    isAllDay: false,
    startAt: new Date("2026-01-01T10:00:00Z"),
    endAt: new Date("2026-01-01T10:30:00Z"),
    timezone: "UTC",
    rrule: "FREQ=DAILY", // open-ended
  });
  let newEventId: string | null = null;
  try {
    // one exception before the split (stays), one at/after the split (moves)
    await updateEventOccurrence({
      eventId: event.id,
      scope: "this",
      occurrenceStart: new Date("2026-01-02T10:00:00Z"),
      fields: { title: "Before split" },
    });
    await updateEventOccurrence({
      eventId: event.id,
      scope: "this",
      occurrenceStart: new Date("2026-01-06T10:00:00Z"),
      fields: { title: "After split" },
    });

    const splitOccurrence = new Date("2026-01-05T10:00:00Z");
    const result = await updateEventOccurrence({
      eventId: event.id,
      scope: "following",
      occurrenceStart: splitOccurrence,
      fields: { title: "New era" },
    });
    assert.ok(result.newEvent);
    newEventId = result.newEvent.id;

    // Old series must stop producing occurrences at/after the split.
    const oldOccs = expandEventOccurrences(
      result.event,
      [],
      new Date("2026-01-01T00:00:00Z"),
      new Date("2026-01-20T00:00:00Z"),
    );
    assert.ok(oldOccs.every((o) => o.start.getTime() < splitOccurrence.getTime()));
    assert.ok(oldOccs.some((o) => o.start.toISOString().slice(0, 10) === "2026-01-04"));

    // New series must start at the split and carry the new title.
    const newOccs = expandEventOccurrences(
      result.newEvent,
      [],
      new Date("2026-01-01T00:00:00Z"),
      new Date("2026-01-20T00:00:00Z"),
    );
    assert.ok(newOccs.length > 0);
    assert.equal(newOccs[0].start.getTime(), splitOccurrence.getTime());
    assert.equal(newOccs[0].title, "New era");

    // Exceptions redistributed: "before split" stays on old, "after split" moves to new.
    const oldExceptions = await db
      .select()
      .from(calendarEventException)
      .where(eq(calendarEventException.eventId, event.id));
    const newExceptions = await db
      .select()
      .from(calendarEventException)
      .where(eq(calendarEventException.eventId, result.newEvent.id));
    assert.equal(oldExceptions.length, 1);
    assert.equal(oldExceptions[0].newTitle, "Before split");
    assert.equal(newExceptions.length, 1);
    assert.equal(newExceptions[0].newTitle, "After split");
  } finally {
    await cleanupEvent(event.id);
    if (newEventId) await cleanupEvent(newEventId);
  }
});

test("delete scope 'following': truncates the series without creating a new one", async () => {
  const event = await createEvent({
    groupId: null,
    title: "Series",
    type: "other",
    isAllDay: false,
    startAt: new Date("2026-01-01T10:00:00Z"),
    endAt: new Date("2026-01-01T10:30:00Z"),
    timezone: "UTC",
    rrule: "FREQ=DAILY",
  });
  try {
    const splitOccurrence = new Date("2026-01-05T10:00:00Z");
    const result = await deleteEventOccurrence({
      eventId: event.id,
      scope: "following",
      occurrenceStart: splitOccurrence,
    });
    assert.equal(result.deletedEventId, null);

    const [refreshed] = await db
      .select()
      .from(calendarEvent)
      .where(eq(calendarEvent.id, event.id))
      .limit(1);
    assert.ok(refreshed);
    const occs = expandEventOccurrences(
      refreshed,
      [],
      new Date("2026-01-01T00:00:00Z"),
      new Date("2026-01-20T00:00:00Z"),
    );
    assert.ok(occs.every((o) => o.start.getTime() < splitOccurrence.getTime()));
    assert.ok(occs.some((o) => o.start.toISOString().slice(0, 10) === "2026-01-04"));
  } finally {
    await cleanupEvent(event.id);
  }
});

test("delete scope 'all': removes the event row and cascades exceptions", async () => {
  const event = await createEvent({
    groupId: null,
    title: "Series",
    type: "other",
    isAllDay: false,
    startAt: new Date("2026-01-01T10:00:00Z"),
    endAt: new Date("2026-01-01T10:30:00Z"),
    timezone: "UTC",
    rrule: "FREQ=DAILY;COUNT=5",
  });
  await updateEventOccurrence({
    eventId: event.id,
    scope: "this",
    occurrenceStart: new Date("2026-01-02T10:00:00Z"),
    fields: { title: "Overridden" },
  });

  const result = await deleteEventOccurrence({ eventId: event.id, scope: "all" });
  assert.equal(result.deletedEventId, event.id);

  const [row] = await db
    .select()
    .from(calendarEvent)
    .where(eq(calendarEvent.id, event.id))
    .limit(1);
  assert.equal(row, undefined);
  const exceptions = await db
    .select()
    .from(calendarEventException)
    .where(eq(calendarEventException.eventId, event.id));
  assert.equal(exceptions.length, 0, "exceptions must cascade-delete with the event");
});

// ─── C1 regression: 'following' on a non-recurring event must not duplicate ─

test("edit scope 'following' on a NON-recurring event updates in place instead of duplicating (C1)", async () => {
  const title = uniqueId("One-off");
  const event = await createEvent({
    groupId: null,
    title,
    type: "other",
    isAllDay: false,
    startAt: new Date("2026-02-01T10:00:00Z"),
    endAt: new Date("2026-02-01T11:00:00Z"),
    timezone: "UTC",
    // no rrule — a single, non-recurring occurrence.
  });
  try {
    const result = await updateEventOccurrence({
      eventId: event.id,
      scope: "following",
      occurrenceStart: event.startAt, // == its own (only) occurrence start
      fields: { title: "Renamed one-off" },
    });

    // Must behave exactly like scope 'all': update in place, no split.
    assert.equal(result.newEvent, undefined, "must not create a new series row");
    assert.equal(result.event.id, event.id);
    assert.equal(result.event.title, "Renamed one-off");

    // Exactly one row must exist anywhere in the table for this original
    // title/id — 'following' previously always inserted a second row.
    const byId = await db.select().from(calendarEvent).where(eq(calendarEvent.id, event.id));
    assert.equal(byId.length, 1, "exactly one row must exist for this event id");
    assert.equal(byId[0].title, "Renamed one-off");

    const byOriginalTitle = await db
      .select()
      .from(calendarEvent)
      .where(eq(calendarEvent.title, title));
    assert.equal(byOriginalTitle.length, 0, "no duplicate row was left under the old title");
  } finally {
    await cleanupEvent(event.id);
  }
});

// ─── C2 regression: one malformed stored rrule must not 500 the whole feed ─

test("getExpandedGroupEvents: a malformed stored rrule on one event is skipped, the rest of the feed still returns (C2)", async () => {
  const groupId = uniqueId("group"); // no real group row needed — the feed query is a plain equality filter
  const good = await createEvent({
    groupId: null,
    title: uniqueId("Good event"),
    type: "other",
    isAllDay: false,
    startAt: new Date("2026-03-01T10:00:00Z"),
    endAt: new Date("2026-03-01T11:00:00Z"),
    timezone: "UTC",
  });
  const badId = uniqueId("evt");
  await db.insert(calendarEvent).values({
    id: badId,
    groupId: null,
    title: uniqueId("Corrupted event"),
    type: "other",
    isAllDay: false,
    startAt: new Date("2026-03-01T10:00:00Z"),
    endAt: new Date("2026-03-01T11:00:00Z"),
    timezone: "UTC",
    // Inserted directly (bypassing createEvent's validation) to simulate a
    // stored rrule that's no longer valid — FREQ=YEARLY is syntactically
    // fine but is rejected by our own FREQ allowlist (DAILY/WEEKLY/MONTHLY),
    // so expanding it always throws.
    rrule: "FREQ=YEARLY",
  });

  try {
    const occs = await getExpandedGroupEvents(
      groupId,
      new Date("2026-02-25T00:00:00Z"),
      new Date("2026-03-10T00:00:00Z"),
    );

    assert.ok(
      occs.some((o) => o.eventId === good.id),
      "the good event must still appear in the feed",
    );
    assert.ok(
      occs.every((o) => o.eventId !== badId),
      "the corrupted event must be skipped, not thrown",
    );
  } finally {
    await cleanupEvent(good.id);
    await cleanupEvent(badId);
  }
});
