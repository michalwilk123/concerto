import { test } from "bun:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { DateTime } from "luxon";
import { db } from "@/db";
import { calendarEvent, calendarEventException, group as groupTable } from "@/db/schema";
import {
  type CalendarEventExceptionRow,
  type CalendarEventRow,
  clampWindow,
  createEvent,
  DEFAULT_EVENT_COLOR,
  deleteEventOccurrence,
  EVENT_COLORS,
  expandEventOccurrences,
  getExpandedEventsForGroups,
  isValidDurationMinutes,
  isValidEventColor,
  MAX_DURATION_MINUTES,
  MAX_OCCURRENCES_PER_EVENT,
  MAX_WINDOW_MS,
  MIN_DURATION_MINUTES,
  updateEventOccurrence,
} from "./calendar-service";

function uniqueId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

// createEvent's calendarEvent.groupId is a real FK to `group` now (general
// events are gone) — every DB-backed test needs a real group row to attach
// to. One shared group, created once and reused/idempotent across runs.
let testGroupIdPromise: Promise<string> | null = null;
async function ensureTestGroup(): Promise<string> {
  if (!testGroupIdPromise) {
    testGroupIdPromise = (async () => {
      const name = "calendar-service.test.ts fixture group";
      const [existing] = await db
        .select({ id: groupTable.id })
        .from(groupTable)
        .where(eq(groupTable.name, name))
        .limit(1);
      if (existing) return existing.id;
      const id = uniqueId("test-group");
      await db.insert(groupTable).values({ id, name }).onConflictDoNothing();
      return id;
    })();
  }
  return testGroupIdPromise;
}

function makeEvent(overrides: Partial<CalendarEventRow> & { groupId: string }): CalendarEventRow {
  const now = new Date();
  return {
    id: overrides.id ?? uniqueId("evt"),
    groupId: overrides.groupId,
    title: overrides.title ?? "Test Event",
    description: overrides.description ?? null,
    type: overrides.type ?? "other",
    location: overrides.location ?? null,
    externalLink: overrides.externalLink ?? null,
    meetingId: overrides.meetingId ?? null,
    startAt: overrides.startAt ?? new Date("2026-01-01T10:00:00Z"),
    durationMinutes: overrides.durationMinutes ?? 60,
    color: overrides.color ?? DEFAULT_EVENT_COLOR,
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
    newDurationMinutes: overrides.newDurationMinutes ?? null,
    newTitle: overrides.newTitle ?? null,
    newDescription: overrides.newDescription ?? null,
    newLocation: overrides.newLocation ?? null,
    createdAt: overrides.createdAt ?? new Date(),
  };
}

const FIXTURE_GROUP_ID = await ensureTestGroup();

// ─── Pure expansion: basic frequencies ─────────────────────────────────────

test("expandEventOccurrences: daily expansion", () => {
  const event = makeEvent({
    groupId: FIXTURE_GROUP_ID,
    startAt: new Date("2026-01-01T10:00:00Z"),
    durationMinutes: 30,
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
  for (const occ of occs) {
    assert.equal(occ.durationMinutes, 30);
    assert.equal(occ.end.getTime() - occ.start.getTime(), 30 * 60_000);
  }
});

test("expandEventOccurrences: weekly with BYDAY expansion", () => {
  const event = makeEvent({
    groupId: FIXTURE_GROUP_ID,
    startAt: new Date("2026-01-01T10:00:00Z"), // any date; BYDAY normalizes
    durationMinutes: 60,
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
    groupId: FIXTURE_GROUP_ID,
    startAt: new Date("2026-01-15T10:00:00Z"),
    durationMinutes: 60,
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
    groupId: FIXTURE_GROUP_ID,
    startAt: new Date("2026-01-01T10:00:00Z"),
    durationMinutes: 30,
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

test("expandEventOccurrences: UNTIL limits occurrences (weekly, last-date)", () => {
  const event = makeEvent({
    groupId: FIXTURE_GROUP_ID,
    startAt: new Date("2026-01-07T10:00:00Z"), // a Wednesday
    durationMinutes: 30,
    timezone: "UTC",
    rrule: "FREQ=WEEKLY;BYDAY=WE;UNTIL=20260128T100000",
  });
  const occs = expandEventOccurrences(
    event,
    [],
    new Date("2026-01-01T00:00:00Z"),
    new Date("2026-06-01T00:00:00Z"),
  );
  assert.deepEqual(
    occs.map((o) => o.start.toISOString().slice(0, 10)),
    ["2026-01-07", "2026-01-14", "2026-01-21", "2026-01-28"],
  );
});

test("expandEventOccurrences: never-ending rule (no COUNT/UNTIL) stays bounded and finite", () => {
  const event = makeEvent({
    groupId: FIXTURE_GROUP_ID,
    startAt: new Date("2020-01-01T10:00:00Z"),
    durationMinutes: 30,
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
    groupId: FIXTURE_GROUP_ID,
    startAt: DateTime.fromObject(
      { year: 2026, month: 1, day: 1, hour: 19 },
      { zone: "Europe/Warsaw" },
    ).toJSDate(),
    durationMinutes: 60,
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

  // Invariant: every single occurrence's START is 19:00 in Europe/Warsaw,
  // regardless of which side of a DST transition it falls on. The derived
  // `end` is elapsed time (start + durationMinutes of real ms), which we
  // check separately below.
  for (const occ of occs) {
    const warsawTime = DateTime.fromJSDate(occ.start, { zone: "utc" }).setZone("Europe/Warsaw");
    assert.equal(
      warsawTime.hour,
      19,
      `occurrence ${occ.start.toISOString()} must be 19:00 in Warsaw`,
    );
    assert.equal(warsawTime.minute, 0);
    // `end` is always exactly durationMinutes of elapsed real time after `start`.
    assert.equal(occ.end.getTime() - occ.start.getTime(), 60 * 60_000);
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

test("DST note: `end` is elapsed real time, not a wall-clock-preserving anchor, across a fall-back transition", () => {
  // Europe/Warsaw falls back 1h at 2026-10-25 03:00 local (CEST->CET). An
  // occurrence starting at 02:30 CEST (still before the fold) with a 90-min
  // duration elapses 90 REAL minutes — landing at 03:00 CET wall-clock (the
  // "second" 02:30-03:00 hour is skipped in elapsed-time terms), not at some
  // wall-clock-preserving 04:00.
  const startWarsaw = DateTime.fromObject(
    { year: 2026, month: 10, day: 25, hour: 2, minute: 30 },
    { zone: "Europe/Warsaw" },
  );
  assert.ok(startWarsaw.isValid);
  const event = makeEvent({
    groupId: FIXTURE_GROUP_ID,
    startAt: startWarsaw.toJSDate(),
    durationMinutes: 90,
    timezone: "Europe/Warsaw",
    rrule: null,
  });
  const occs = expandEventOccurrences(
    event,
    [],
    new Date("2026-10-24T00:00:00Z"),
    new Date("2026-10-26T00:00:00Z"),
  );
  assert.equal(occs.length, 1);
  const occ = occs[0];
  assert.equal(occ.end.getTime() - occ.start.getTime(), 90 * 60_000, "end is elapsed real time");
});

// ─── Exceptions ─────────────────────────────────────────────────────────────

test("expandEventOccurrences: cancelled exception removes the occurrence", () => {
  const event = makeEvent({
    groupId: FIXTURE_GROUP_ID,
    startAt: new Date("2026-01-01T10:00:00Z"),
    durationMinutes: 30,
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

test("expandEventOccurrences: moved exception overrides start AND duration (newDurationMinutes)", () => {
  const event = makeEvent({
    groupId: FIXTURE_GROUP_ID,
    startAt: new Date("2026-01-01T10:00:00Z"),
    durationMinutes: 30,
    timezone: "UTC",
    rrule: "FREQ=DAILY;COUNT=5",
  });
  const originalStart = new Date("2026-01-03T10:00:00Z");
  const movedStart = new Date("2026-01-03T15:00:00Z");
  const exceptions = [
    makeException(event.id, originalStart, { newStartAt: movedStart, newDurationMinutes: 120 }),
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
  assert.equal(moved.durationMinutes, 120);
  assert.equal(moved.end.getTime(), movedStart.getTime() + 120 * 60_000);
  // occurrenceStart (the stable key) must remain the ORIGINAL start.
  assert.equal(moved.occurrenceStart.getTime(), originalStart.getTime());

  // Untouched occurrences keep the series' own duration.
  const untouched = occs.find((o) => o.occurrenceStart.getTime() !== originalStart.getTime());
  assert.equal(untouched?.durationMinutes, 30);
});

test("expandEventOccurrences: exception overriding only newStartAt keeps the series' durationMinutes", () => {
  const event = makeEvent({
    groupId: FIXTURE_GROUP_ID,
    startAt: new Date("2026-01-01T10:00:00Z"),
    durationMinutes: 45,
    timezone: "UTC",
    rrule: "FREQ=DAILY;COUNT=3",
  });
  const originalStart = new Date("2026-01-02T10:00:00Z");
  const movedStart = new Date("2026-01-02T12:00:00Z");
  const exceptions = [makeException(event.id, originalStart, { newStartAt: movedStart })];
  const occs = expandEventOccurrences(
    event,
    exceptions,
    new Date("2026-01-01T00:00:00Z"),
    new Date("2026-01-10T00:00:00Z"),
  );
  const moved = occs.find((o) => o.occurrenceStart.getTime() === originalStart.getTime());
  assert.ok(moved);
  assert.equal(moved.durationMinutes, 45, "duration falls back to the series' own value");
  assert.equal(moved.end.getTime(), movedStart.getTime() + 45 * 60_000);
});

test("expandEventOccurrences: exception overrides title/description/location only", () => {
  const event = makeEvent({
    groupId: FIXTURE_GROUP_ID,
    startAt: new Date("2026-01-01T10:00:00Z"),
    durationMinutes: 30,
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

// ─── Non-recurring, window intersection, color/duration passthrough ──────

test("expandEventOccurrences: non-recurring single occurrence carries color + durationMinutes", () => {
  const event = makeEvent({
    groupId: FIXTURE_GROUP_ID,
    startAt: new Date("2026-02-01T10:00:00Z"),
    durationMinutes: 60,
    color: "orange",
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
  assert.equal(occs[0].color, "orange");
  assert.equal(occs[0].durationMinutes, 60);
  assert.equal(occs[0].source, "group_event");
  assert.equal(occs[0].groupId, FIXTURE_GROUP_ID);
});

test("expandEventOccurrences: window intersection includes an event starting before `from` but ending inside", () => {
  const event = makeEvent({
    groupId: FIXTURE_GROUP_ID,
    startAt: new Date("2026-01-01T20:00:00Z"),
    durationMinutes: 600, // 10 hours, spans midnight into 2026-01-02
    timezone: "UTC",
    rrule: null,
  });
  const occs = expandEventOccurrences(
    event,
    [],
    new Date("2026-01-02T00:00:00Z"),
    new Date("2026-01-03T00:00:00Z"),
  );
  assert.equal(
    occs.length,
    1,
    "event overlapping the window must be included even though it starts earlier",
  );
});

test("expandEventOccurrences: event entirely outside the window is excluded", () => {
  const event = makeEvent({
    groupId: FIXTURE_GROUP_ID,
    startAt: new Date("2026-01-01T00:00:00Z"),
    durationMinutes: 60,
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
    groupId: FIXTURE_GROUP_ID,
    startAt: new Date("2026-01-01T00:00:00Z"),
    durationMinutes: 30,
    timezone: "UTC",
    rrule: "FREQ=DAILY", // ~730 occurrences over 2 years, well above the cap
  });
  const from = new Date("2026-01-01T00:00:00Z");
  const to = new Date("2028-01-01T00:00:00Z"); // exactly 2 years, within clamp
  const occs = expandEventOccurrences(event, [], from, to);
  assert.ok(occs.length <= MAX_OCCURRENCES_PER_EVENT);
  assert.equal(occs.length, MAX_OCCURRENCES_PER_EVENT);
});

// ─── Color/duration validation ─────────────────────────────────────────────

test("isValidDurationMinutes: accepts integers in [15, 1440], rejects everything else", () => {
  assert.equal(isValidDurationMinutes(MIN_DURATION_MINUTES), true);
  assert.equal(isValidDurationMinutes(MAX_DURATION_MINUTES), true);
  assert.equal(isValidDurationMinutes(60), true);
  assert.equal(isValidDurationMinutes(MIN_DURATION_MINUTES - 1), false);
  assert.equal(isValidDurationMinutes(MAX_DURATION_MINUTES + 1), false);
  assert.equal(isValidDurationMinutes(60.5), false);
  assert.equal(isValidDurationMinutes(0), false);
  assert.equal(isValidDurationMinutes(-30), false);
});

test("isValidEventColor: accepts exactly the 8 documented preset keys", () => {
  assert.equal(EVENT_COLORS.length, 8);
  for (const color of EVENT_COLORS) {
    assert.equal(isValidEventColor(color), true);
  }
  assert.equal(isValidEventColor("purple"), false);
  assert.equal(isValidEventColor(""), false);
  assert.equal(isValidEventColor(DEFAULT_EVENT_COLOR), true);
});

// ─── DB-backed: create, edit scopes, delete scopes ─────────────────────────

async function cleanupEvent(id: string): Promise<void> {
  await db.delete(calendarEvent).where(eq(calendarEvent.id, id));
}

test("createEvent: validates timezone, type, rrule, color, and durationMinutes", async () => {
  await assert.rejects(() =>
    createEvent({
      groupId: FIXTURE_GROUP_ID,
      title: "Bad tz",
      type: "other",
      startAt: new Date(),
      durationMinutes: 60,
      color: DEFAULT_EVENT_COLOR,
      timezone: "Not/AZone",
    }),
  );
  await assert.rejects(() =>
    createEvent({
      groupId: FIXTURE_GROUP_ID,
      title: "Bad type",
      type: "not-a-real-type",
      startAt: new Date(),
      durationMinutes: 60,
      color: DEFAULT_EVENT_COLOR,
      timezone: "UTC",
    }),
  );
  await assert.rejects(() =>
    createEvent({
      groupId: FIXTURE_GROUP_ID,
      title: "Bad freq",
      type: "other",
      startAt: new Date(),
      durationMinutes: 60,
      color: DEFAULT_EVENT_COLOR,
      timezone: "UTC",
      rrule: "FREQ=HOURLY",
    }),
  );
  await assert.rejects(() =>
    createEvent({
      groupId: FIXTURE_GROUP_ID,
      title: "Bad color",
      type: "other",
      startAt: new Date(),
      durationMinutes: 60,
      color: "not-a-real-color",
      timezone: "UTC",
    }),
  );
  await assert.rejects(() =>
    createEvent({
      groupId: FIXTURE_GROUP_ID,
      title: "Bad duration (too short)",
      type: "other",
      startAt: new Date(),
      durationMinutes: 5,
      color: DEFAULT_EVENT_COLOR,
      timezone: "UTC",
    }),
  );
  await assert.rejects(() =>
    createEvent({
      groupId: FIXTURE_GROUP_ID,
      title: "Bad duration (too long)",
      type: "other",
      startAt: new Date(),
      durationMinutes: 1441,
      color: DEFAULT_EVENT_COLOR,
      timezone: "UTC",
    }),
  );
  await assert.rejects(() =>
    createEvent({
      groupId: FIXTURE_GROUP_ID,
      title: "Bad duration (non-integer)",
      type: "other",
      startAt: new Date(),
      durationMinutes: 60.5,
      color: DEFAULT_EVENT_COLOR,
      timezone: "UTC",
    }),
  );
});

test("createEvent: persists a recurring group event with duration + color", async () => {
  const row = await createEvent({
    groupId: FIXTURE_GROUP_ID,
    title: "Weekly rehearsal",
    type: "rehearsal",
    startAt: new Date("2026-01-07T18:00:00Z"),
    durationMinutes: 90,
    color: "teal",
    timezone: "Europe/Warsaw",
    rrule: "FREQ=WEEKLY;BYDAY=WE",
  });
  try {
    assert.ok(row.id);
    assert.equal(row.title, "Weekly rehearsal");
    assert.equal(row.rrule, "FREQ=WEEKLY;BYDAY=WE");
    assert.equal(row.durationMinutes, 90);
    assert.equal(row.color, "teal");
    assert.equal(row.groupId, FIXTURE_GROUP_ID);
  } finally {
    await cleanupEvent(row.id);
  }
});

test("createEvent: defaults color to the shared default when not specified is enforced by the API layer, not this function — service requires an explicit color", async () => {
  // calendar-service.createEvent has no implicit default; the API route is
  // responsible for defaulting `color` to DEFAULT_EVENT_COLOR before calling
  // in. Documented here so the contract doesn't silently drift.
  await assert.rejects(() =>
    createEvent({
      groupId: FIXTURE_GROUP_ID,
      title: "No color supplied",
      type: "other",
      startAt: new Date(),
      durationMinutes: 60,
      // @ts-expect-error color is required by CreateEventInput
      color: undefined,
      timezone: "UTC",
    }),
  );
});

test("edit scope 'this': creates an exception without touching the series", async () => {
  const event = await createEvent({
    groupId: FIXTURE_GROUP_ID,
    title: "Series",
    type: "other",
    startAt: new Date("2026-01-01T10:00:00Z"),
    durationMinutes: 30,
    color: DEFAULT_EVENT_COLOR,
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
    groupId: FIXTURE_GROUP_ID,
    title: "Series",
    type: "other",
    startAt: new Date("2026-01-01T10:00:00Z"),
    durationMinutes: 30,
    color: DEFAULT_EVENT_COLOR,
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

test("edit scope 'all': updates the row (incl. duration/color) and preserves exceptions when the schedule is untouched", async () => {
  const event = await createEvent({
    groupId: FIXTURE_GROUP_ID,
    title: "Series",
    type: "other",
    startAt: new Date("2026-01-01T10:00:00Z"),
    durationMinutes: 30,
    color: DEFAULT_EVENT_COLOR,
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
      fields: {
        title: "Renamed series",
        description: "New description",
        durationMinutes: 45,
        color: "rose",
      },
    });
    assert.equal(result.exceptionsCleared, false);
    assert.equal(result.event.title, "Renamed series");
    assert.equal(result.event.description, "New description");
    assert.equal(result.event.durationMinutes, 45);
    assert.equal(result.event.color, "rose");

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
    groupId: FIXTURE_GROUP_ID,
    title: "Series",
    type: "other",
    startAt: new Date("2026-01-01T10:00:00Z"),
    durationMinutes: 30,
    color: DEFAULT_EVENT_COLOR,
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
    groupId: FIXTURE_GROUP_ID,
    title: "Series",
    type: "other",
    startAt: new Date("2026-01-01T10:00:00Z"),
    durationMinutes: 30,
    color: DEFAULT_EVENT_COLOR,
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
    groupId: FIXTURE_GROUP_ID,
    title: "Series",
    type: "other",
    startAt: new Date("2026-01-01T10:00:00Z"),
    durationMinutes: 30,
    color: DEFAULT_EVENT_COLOR,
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
    groupId: FIXTURE_GROUP_ID,
    title: "Series",
    type: "other",
    startAt: new Date("2026-01-01T10:00:00Z"),
    durationMinutes: 30,
    color: DEFAULT_EVENT_COLOR,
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
    groupId: FIXTURE_GROUP_ID,
    title,
    type: "other",
    startAt: new Date("2026-02-01T10:00:00Z"),
    durationMinutes: 60,
    color: DEFAULT_EVENT_COLOR,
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

test("getExpandedEventsForGroups: a malformed stored rrule on one event is skipped, the rest of the feed still returns (C2)", async () => {
  const good = await createEvent({
    groupId: FIXTURE_GROUP_ID,
    title: uniqueId("Good event"),
    type: "other",
    startAt: new Date("2026-03-01T10:00:00Z"),
    durationMinutes: 60,
    color: DEFAULT_EVENT_COLOR,
    timezone: "UTC",
  });
  const badId = uniqueId("evt");
  await db.insert(calendarEvent).values({
    id: badId,
    groupId: FIXTURE_GROUP_ID,
    title: uniqueId("Corrupted event"),
    type: "other",
    startAt: new Date("2026-03-01T10:00:00Z"),
    durationMinutes: 60,
    color: DEFAULT_EVENT_COLOR,
    timezone: "UTC",
    // Inserted directly (bypassing createEvent's validation) to simulate a
    // stored rrule that's no longer valid — FREQ=YEARLY is syntactically
    // fine but is rejected by our own FREQ allowlist (DAILY/WEEKLY/MONTHLY),
    // so expanding it always throws.
    rrule: "FREQ=YEARLY",
  });

  try {
    const occs = await getExpandedEventsForGroups(
      [FIXTURE_GROUP_ID],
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

test("getExpandedEventsForGroups: combines requested groups without exposing other groups", async () => {
  const otherGroupId = uniqueId("test-group-other");
  const excludedGroupId = uniqueId("test-group-excluded");
  await db.insert(groupTable).values({ id: otherGroupId, name: uniqueId("Other group") });
  await db.insert(groupTable).values({ id: excludedGroupId, name: uniqueId("Excluded group") });

  const inFixtureGroup = await createEvent({
    groupId: FIXTURE_GROUP_ID,
    title: uniqueId("In fixture group"),
    type: "other",
    startAt: new Date("2026-04-01T10:00:00Z"),
    durationMinutes: 60,
    color: DEFAULT_EVENT_COLOR,
    timezone: "UTC",
  });
  const inOtherGroup = await createEvent({
    groupId: otherGroupId,
    title: uniqueId("In other group"),
    type: "other",
    startAt: new Date("2026-04-01T10:00:00Z"),
    durationMinutes: 60,
    color: DEFAULT_EVENT_COLOR,
    timezone: "UTC",
  });
  const excluded = await createEvent({
    groupId: excludedGroupId,
    title: uniqueId("Excluded event"),
    type: "other",
    startAt: new Date("2026-04-01T10:00:00Z"),
    durationMinutes: 60,
    color: DEFAULT_EVENT_COLOR,
    timezone: "UTC",
  });

  try {
    const occs = await getExpandedEventsForGroups(
      [FIXTURE_GROUP_ID, otherGroupId],
      new Date("2026-03-25T00:00:00Z"),
      new Date("2026-04-10T00:00:00Z"),
    );
    assert.ok(occs.some((o) => o.eventId === inFixtureGroup.id));
    assert.ok(occs.some((o) => o.eventId === inOtherGroup.id));
    assert.ok(occs.every((o) => o.eventId !== excluded.id));
    assert.ok(occs.every((o) => [FIXTURE_GROUP_ID, otherGroupId].includes(o.groupId)));
    assert.ok(occs.every((o) => o.source === "group_event"));
  } finally {
    await cleanupEvent(inFixtureGroup.id);
    await cleanupEvent(inOtherGroup.id);
    await cleanupEvent(excluded.id);
    await db.delete(groupTable).where(eq(groupTable.id, otherGroupId));
    await db.delete(groupTable).where(eq(groupTable.id, excludedGroupId));
  }
});

test("getExpandedEventsForGroups: includes a non-recurring event moved into the window by an exception", async () => {
  const originalStart = new Date("2026-01-10T10:00:00Z");
  const movedStart = new Date("2026-07-10T10:00:00Z");
  const event = await createEvent({
    groupId: FIXTURE_GROUP_ID,
    title: uniqueId("Moved into window"),
    type: "other",
    startAt: originalStart,
    durationMinutes: 60,
    color: DEFAULT_EVENT_COLOR,
    timezone: "UTC",
  });

  try {
    await updateEventOccurrence({
      eventId: event.id,
      scope: "this",
      occurrenceStart: originalStart,
      fields: { startAt: movedStart },
    });

    const occurrences = await getExpandedEventsForGroups(
      [FIXTURE_GROUP_ID],
      new Date("2026-07-01T00:00:00Z"),
      new Date("2026-08-01T00:00:00Z"),
    );
    const moved = occurrences.find((occurrence) => occurrence.eventId === event.id);
    assert.ok(moved, "the moved occurrence should survive the SQL candidate filter");
    assert.equal(moved.start.getTime(), movedStart.getTime());
    assert.equal(moved.occurrenceStart.getTime(), originalStart.getTime());
  } finally {
    await cleanupEvent(event.id);
  }
});

test("getExpandedEventsForGroups: includes a recurring occurrence moved far into the window", async () => {
  const originalStart = new Date("2026-01-07T10:00:00Z");
  const movedStart = new Date("2026-07-10T10:00:00Z");
  const event = await createEvent({
    groupId: FIXTURE_GROUP_ID,
    title: uniqueId("Recurring moved into window"),
    type: "other",
    startAt: originalStart,
    durationMinutes: 60,
    color: DEFAULT_EVENT_COLOR,
    timezone: "UTC",
    rrule: "FREQ=WEEKLY;COUNT=1",
  });

  try {
    await updateEventOccurrence({
      eventId: event.id,
      scope: "this",
      occurrenceStart: originalStart,
      fields: { startAt: movedStart },
    });

    const occurrences = await getExpandedEventsForGroups(
      [FIXTURE_GROUP_ID],
      new Date("2026-07-01T00:00:00Z"),
      new Date("2026-08-01T00:00:00Z"),
    );
    const moved = occurrences.find((occurrence) => occurrence.eventId === event.id);
    assert.ok(
      moved,
      "the moved recurring occurrence should be considered outside its RRULE window",
    );
    assert.equal(moved.start.getTime(), movedStart.getTime());
    assert.equal(moved.occurrenceStart.getTime(), originalStart.getTime());
  } finally {
    await cleanupEvent(event.id);
  }
});
