// IANA timezone <-> UTC conversion helpers for the calendar UI. Wall-clock ->
// UTC conversion is delegated to luxon (already a client dependency — see
// components/CreateMeetingModal.tsx's combineToISO), which correctly resolves
// DST-ambiguous (fall-back) and DST-nonexistent (spring-forward) wall times.
// A hand-rolled Intl-based two-pass offset guess used to live here, but it
// diverged from luxon by up to 1h exactly at DST boundaries (e.g. Warsaw
// 2026-10-25 02:30 — ambiguous, occurs twice — and New York 2026-03-08
// 02:30 — nonexistent, skipped forward — picked the wrong offset in each
// case). UTC -> wall-clock reads (utcToZonedParts) are unambiguous by nature
// (a real UTC instant always maps to exactly one wall-clock reading in any
// zone), so that direction is still done with the built-in Intl API to avoid
// pulling luxon into every read path.

import { DateTime } from "luxon";

/**
 * Converts a wall-clock date/time (as entered by the user, meant to be read
 * in `timeZone`) into the UTC instant it represents. Delegates to luxon for
 * DST-correct resolution of ambiguous/nonexistent wall times.
 */
export function zonedWallTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): Date {
  const dt = DateTime.fromObject(
    { year, month, day, hour, minute, second: 0, millisecond: 0 },
    { zone: timeZone },
  );
  if (!dt.isValid) {
    throw new Error(
      `Invalid wall-clock date/time for timezone ${timeZone}: ${dt.invalidReason} ${dt.invalidExplanation ?? ""}`,
    );
  }
  return dt.toUTC().toJSDate();
}

export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

/** Reads the wall-clock date/time that a UTC instant corresponds to in `timeZone`. */
export function utcToZonedParts(date: Date, timeZone: string): ZonedParts {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
  const map: Record<string, string> = {};
  for (const part of dtf.formatToParts(date)) {
    if (part.type !== "literal") map[part.type] = part.value;
  }
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour),
    minute: Number(map.minute),
  };
}

export function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** Formats zoned parts as <input type="date"> value ("YYYY-MM-DD"). */
export function partsToDateInput(parts: ZonedParts): string {
  return `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`;
}

/** Formats zoned parts as <input type="time"> value ("HH:MM"). */
export function partsToTimeInput(parts: ZonedParts): string {
  return `${pad2(parts.hour)}:${pad2(parts.minute)}`;
}

/**
 * Converts a "YYYY-MM-DD" <input type="date"> value into a local `Date` at
 * local midnight, for handing to react-day-picker's `selected`/`defaultMonth`
 * props. Deliberately `new Date(y, m-1, d)` (reads back the intended calendar
 * day regardless of the browser's local offset) rather than
 * `new Date(dateInput)` (parses as UTC midnight, which can read back as the
 * previous day in negative-UTC-offset zones) — the same convention already
 * used by weekdayCodeForDateInput (components/calendar/rrule-builder.ts).
 */
export function dateInputToLocalDate(dateInput: string): Date {
  const [y, m, d] = dateInput.split("-").map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}

/**
 * Inverse of dateInputToLocalDate: reads a `Date` produced by
 * react-day-picker's `onSelect` back into a "YYYY-MM-DD" <input type="date">
 * string, using its local y/m/d getters only (never `.toISOString()`, which
 * would shift by a day near timezone edges since it re-reads the date as a
 * UTC instant).
 */
export function localDateToDateInput(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

export function getBrowserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function listTimeZones(): string[] {
  try {
    // Intl.supportedValuesOf is broadly supported in evergreen browsers; fall
    // back to just the browser's own zone if it's unavailable.
    if (typeof Intl.supportedValuesOf === "function") {
      return Intl.supportedValuesOf("timeZone");
    }
  } catch {
    // fall through
  }
  return [getBrowserTimeZone()];
}
