// Bare RRULE string build/parse helpers (client-side, no DTSTART — the
// backend anchors recurrence to the event's own startAt + timezone, see
// lib/services/calendar-service.ts). Hand-rolled instead of pulling in the
// `rrule` npm package on the client: the bounded grammar we emit/accept here
// (FREQ + optional BYDAY + optional COUNT/UNTIL) is trivial to parse.

export type RecurrenceFreq = "none" | "daily" | "weekly" | "monthly";
export type RecurrenceEndMode = "never" | "count" | "until";

export const WEEKDAY_CODES = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] as const;
export type WeekdayCode = (typeof WEEKDAY_CODES)[number];

export interface RecurrenceConfig {
  freq: RecurrenceFreq;
  byDay: WeekdayCode[];
  endMode: RecurrenceEndMode;
  count: number | null;
  /** <input type="date"> value ("YYYY-MM-DD"), inclusive last occurrence day. */
  until: string | null;
}

export const DEFAULT_RECURRENCE: RecurrenceConfig = {
  freq: "none",
  byDay: [],
  endMode: "never",
  count: null,
  until: null,
};

/** Builds a bare RRULE string, or null when recurrence is off. */
export function buildRRuleString(config: RecurrenceConfig): string | null {
  if (config.freq === "none") return null;
  const parts = [`FREQ=${config.freq.toUpperCase()}`];
  if (config.freq === "weekly" && config.byDay.length > 0) {
    parts.push(`BYDAY=${config.byDay.join(",")}`);
  }
  if (config.endMode === "count" && config.count && config.count > 0) {
    parts.push(`COUNT=${Math.floor(config.count)}`);
  } else if (config.endMode === "until" && config.until) {
    const compact = config.until.replace(/-/g, "");
    if (/^\d{8}$/.test(compact)) {
      // End-of-day so the chosen calendar day's occurrence is always included
      // regardless of its own time-of-day (see calendar-service.ts's floating
      // time domain: UNTIL is compared using the same "wall-clock digits read
      // as UTC getters" convention as every other instant in this system).
      parts.push(`UNTIL=${compact}T235959Z`);
    }
  }
  return parts.join(";");
}

/**
 * True when `config` is exactly a weekly recurrence with at most one BYDAY
 * and no end condition (COUNT/UNTIL) — the only recurrence shape the
 * simplified, Google-Meet-style UI (EventFormModal) can produce. A stored
 * rrule that doesn't match this shape (daily/monthly, multiple BYDAY, or any
 * end condition) is legacy from the old, richer recurrence editor and is
 * surfaced in the UI as "Custom (kept)" instead of being force-fit into one
 * of the two simple options.
 */
export function isSimpleWeeklyRecurrence(config: RecurrenceConfig): boolean {
  return config.freq === "weekly" && config.byDay.length <= 1 && config.endMode === "never";
}

const DOW_TO_WEEKDAY_CODE: readonly WeekdayCode[] = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

/**
 * Weekday code (MO..SU) for a "YYYY-MM-DD" <input type="date"> value. Used to
 * derive the simplified "Repeats weekly on <weekday>" option live from the
 * form's own start-date field, instead of storing a separately-chosen
 * weekday — constructing `new Date(year, month - 1, day)` from the parsed
 * components (not `new Date(dateInput)`, which parses as UTC midnight) reads
 * back the intended calendar day's weekday regardless of the browser's local
 * offset, since no timezone conversion is involved.
 */
export function weekdayCodeForDateInput(dateInput: string): WeekdayCode {
  const [y, m, d] = dateInput.split("-").map(Number);
  return DOW_TO_WEEKDAY_CODE[new Date(y, (m || 1) - 1, d || 1).getDay()];
}

/** Full weekday name (e.g. "Wednesday") for a "YYYY-MM-DD" date-input value,
 *  in the browser's own locale — same convention as the rest of the calendar
 *  UI's date formatting (see EventDetailModal.tsx's formatDateRange). */
export function weekdayLongNameForDateInput(dateInput: string): string {
  const [y, m, d] = dateInput.split("-").map(Number);
  return new Date(y, (m || 1) - 1, d || 1).toLocaleDateString(undefined, { weekday: "long" });
}

/** Builds the bare RRULE string for the simplified "Repeats weekly" option —
 *  always weekly on the single weekday derived from the chosen start date,
 *  with no end condition. */
export function buildSimpleWeeklyRRule(dateInput: string): string {
  return `FREQ=WEEKLY;BYDAY=${weekdayCodeForDateInput(dateInput)}`;
}

/** Parses a stored bare RRULE string back into form-control state. */
export function parseRRuleString(rrule: string | null | undefined): RecurrenceConfig {
  if (!rrule) return { ...DEFAULT_RECURRENCE };

  const fields: Record<string, string> = {};
  for (const segment of rrule.split(";")) {
    const eq = segment.indexOf("=");
    if (eq === -1) continue;
    fields[segment.slice(0, eq).toUpperCase()] = segment.slice(eq + 1);
  }

  const freqRaw = (fields.FREQ ?? "").toLowerCase();
  const freq: RecurrenceFreq =
    freqRaw === "daily" || freqRaw === "weekly" || freqRaw === "monthly"
      ? (freqRaw as RecurrenceFreq)
      : "none";

  const byDay = fields.BYDAY
    ? (fields.BYDAY.split(",").filter((d) =>
        WEEKDAY_CODES.includes(d as WeekdayCode),
      ) as WeekdayCode[])
    : [];

  let endMode: RecurrenceEndMode = "never";
  let count: number | null = null;
  let until: string | null = null;
  if (fields.COUNT) {
    endMode = "count";
    count = Number(fields.COUNT) || null;
  } else if (fields.UNTIL) {
    endMode = "until";
    const m = fields.UNTIL.match(/^(\d{4})(\d{2})(\d{2})/);
    until = m ? `${m[1]}-${m[2]}-${m[3]}` : null;
  }

  return { freq, byDay, endMode, count, until };
}
