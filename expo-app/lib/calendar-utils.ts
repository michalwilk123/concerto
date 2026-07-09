// Date/time helpers for the read-only Expo calendar. Timed occurrences are
// always read in the DEVICE's local timezone (matches the app's existing
// `new Date(x).toLocaleDateString()` convention, e.g. meetings.tsx/files.tsx).
// All-day/date-only occurrences must instead be read in the EVENT's own
// timezone (occ.timezone) — a UTC-instant -> device-local-Date conversion can
// shift the displayed day for a viewer in a different timezone than the
// event. This is the same class of bug the web client fixed (see
// PHASE1_NOTES.md "Phase 2 review fixes" B2, components/calendar/
// EventDetailModal.tsx's formatDateRange / CalendarPanel.tsx). Backend
// convention: an all-day occurrence's `end` is EXCLUSIVE midnight in the
// event's timezone, so the last inclusive day is read a moment before it.
//
// luxon is not an expo-app dependency (per the ticket, don't add it) — all
// zoned reads below use the built-in Intl API instead, which is fine because
// we only ever read a UTC instant in a timezone (unambiguous), never the
// reverse (wall-clock -> UTC, which is where DST ambiguity lives and would
// need luxon).

import type { CalendarOccurrence } from "@/lib/types";

export function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** "YYYY-MM-DD" for a UTC instant read in the DEVICE's local timezone. */
export function getLocalDayKey(date: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

/** "YYYY-MM-DD" for a UTC instant read in a specific IANA timezone. */
export function getZonedDayKey(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(iso));
}

/** The calendar day (device-local for timed occurrences, event-tz for
 *  all-day) an occurrence STARTS on. Used to bucket the agenda list and as
 *  the frame of reference for occurrenceEndDayKey/coveredDayKeys below. */
export function occurrenceStartDayKey(occ: CalendarOccurrence): string {
  if (occ.isAllDay) return getZonedDayKey(occ.start, occ.timezone ?? "UTC");
  return getLocalDayKey(new Date(occ.start));
}

/** The last INCLUSIVE calendar day an occurrence covers, in the same frame
 *  as occurrenceStartDayKey. */
export function occurrenceEndDayKey(occ: CalendarOccurrence): string {
  if (occ.isAllDay) {
    // end is exclusive midnight in the event's tz — step back a moment to
    // land on the last inclusive day.
    const lastMoment = new Date(new Date(occ.end).getTime() - 1);
    return getZonedDayKey(lastMoment.toISOString(), occ.timezone ?? "UTC");
  }
  return getLocalDayKey(new Date(occ.end));
}

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
// A month grid only ever needs ~6 weeks of days; this just guards against a
// pathologically long occurrence burning cycles walking days no grid shows.
const MAX_MARK_SPAN_DAYS = 62;

/** Every calendar day (inclusive, same frame as occurrenceStartDayKey) an
 *  occurrence covers, clipped to [windowFrom, windowTo]. Used for the month
 *  grid's dot marking so a multi-day timed/all-day event marks every day it
 *  spans, not just its start day. */
export function coveredDayKeys(
  occ: CalendarOccurrence,
  windowFrom: Date,
  windowTo: Date,
): string[] {
  const zone = occ.isAllDay ? (occ.timezone ?? "UTC") : null;
  const dayKeyOf = (d: Date) => (zone ? getZonedDayKey(d.toISOString(), zone) : getLocalDayKey(d));

  const occEnd = occ.isAllDay ? new Date(new Date(occ.end).getTime() - 1) : new Date(occ.end);
  const occStart = new Date(occ.start);

  const clippedStart = occStart.getTime() < windowFrom.getTime() ? windowFrom : occStart;
  const clippedEnd = occEnd.getTime() > windowTo.getTime() ? windowTo : occEnd;
  if (clippedStart.getTime() > clippedEnd.getTime()) return [];

  const keys: string[] = [];
  const seen = new Set<string>();
  let cursor = clippedStart;
  for (let i = 0; i <= MAX_MARK_SPAN_DAYS && cursor.getTime() <= clippedEnd.getTime(); i++) {
    const key = dayKeyOf(cursor);
    if (!seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
    cursor = new Date(cursor.getTime() + ONE_DAY_MS);
  }
  return keys;
}

const DATE_FMT: Intl.DateTimeFormatOptions = { year: "numeric", month: "short", day: "numeric" };
const TIME_FMT: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit" };

export function formatTimeLocal(iso: string): string {
  return new Date(iso).toLocaleTimeString(undefined, TIME_FMT);
}

export function formatDateLocal(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, DATE_FMT);
}

/** Formats a "YYYY-MM-DD" day key (device-local or zoned, per the callers
 *  above) as a short date string, e.g. "9 Jul 2026" / "Jul 9, 2026". */
export function formatDayKey(dayKey: string): string {
  const [y, m, d] = dayKey.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(undefined, {
    ...DATE_FMT,
    timeZone: "UTC",
  });
}

/** Agenda row subtitle: "" for a single-day timed event's own start day
 *  isn't returned here (callers show the start time separately) — this is
 *  just the "until <date>" suffix for occurrences spanning multiple days,
 *  or "" when the occurrence doesn't span past its start day. */
export function untilSuffix(occ: CalendarOccurrence): string {
  const startKey = occurrenceStartDayKey(occ);
  const endKey = occurrenceEndDayKey(occ);
  return endKey > startKey ? `until ${formatDayKey(endKey)}` : "";
}

/** Agenda row prefix for a multi-day occurrence bucketed under a day OTHER
 *  than its actual start day (i.e. it started before the visible month and
 *  is being listed under the first visible day it still covers — see
 *  calendar.tsx's `sections` builder). "" when the occurrence is bucketed
 *  under its own start day, mirroring untilSuffix's "" convention. Same
 *  tz frame as occurrenceStartDayKey (event tz for all-day, device-local
 *  for timed). */
export function startedPrefix(occ: CalendarOccurrence, bucketDayKey: string): string {
  const startKey = occurrenceStartDayKey(occ);
  return startKey < bucketDayKey ? `started ${formatDayKey(startKey)}` : "";
}

/** Detail view date/time line, mirroring the web client's
 *  EventDetailModal.formatDateRange (components/calendar/EventDetailModal.tsx). */
export function formatOccurrenceDateRange(occ: CalendarOccurrence): string {
  if (occ.isAllDay) {
    const startKey = occurrenceStartDayKey(occ);
    const endKey = occurrenceEndDayKey(occ);
    return startKey === endKey
      ? formatDayKey(startKey)
      : `${formatDayKey(startKey)} – ${formatDayKey(endKey)}`;
  }

  const sameDay = getLocalDayKey(new Date(occ.start)) === getLocalDayKey(new Date(occ.end));
  if (sameDay) {
    return `${formatDateLocal(occ.start)}, ${formatTimeLocal(occ.start)} – ${formatTimeLocal(occ.end)}`;
  }
  return `${formatDateLocal(occ.start)} ${formatTimeLocal(occ.start)} – ${formatDateLocal(occ.end)} ${formatTimeLocal(occ.end)}`;
}

/** First day of `month` (1-indexed, matches react-native-calendars'
 *  DateData.month) padded by a week on each side — the window fetched from
 *  the backend so month-grid dots and "until <date>" suffixes near the
 *  edges of the visible month are still correct. */
export function getMonthWindow(year: number, month: number): { from: Date; to: Date } {
  const from = new Date(Date.UTC(year, month - 1, 1 - 7));
  const to = new Date(Date.UTC(year, month, 1 + 7));
  return { from, to };
}
