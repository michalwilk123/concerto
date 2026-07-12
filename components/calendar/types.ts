// Client-side mirror of the calendar occurrence/event shapes served by the
// backend (lib/services/calendar-service.ts / app/api/calendar/route.ts).
// Duplicated here instead of imported because the service module pulls in
// server-only code (db driver) that must never reach the client bundle.

export type EditScope = "this" | "following" | "all";

export type CalendarSource = "group_event" | "meeting";

/** One expanded occurrence as returned by GET /api/calendar. */
export interface CalendarOccurrence {
  eventId: string;
  // ISO instant — the ORIGINAL (un-overridden) start of this occurrence.
  // Stable key used to address a single occurrence for scoped edits/deletes.
  occurrenceStart: string;
  start: string;
  // Derived, read-only: zoned start + durationMinutes. Never accepted as
  // write input (create/update send `durationMinutes`, never `end`).
  end: string;
  durationMinutes: number;
  // One of EVENT_COLORS' keys (components/calendar/event-colors.ts). An
  // unrecognized value from the server falls back to the default there.
  color: string;
  title: string;
  description: string | null;
  type: string;
  location: string | null;
  externalLink: string | null;
  meetingId: string | null;
  isRecurring: boolean;
  timezone: string;
  groupId: string;
  groupName: string;
  source: CalendarSource;
}

/**
 * The raw calendarEvent DB row as returned by GET /api/events/[id] (JSON —
 * dates arrive as ISO strings). Used only to pre-fill the edit form's
 * recurrence controls (rrule/timezone); the feed (GET /api/calendar) never
 * exposes the raw rrule string.
 */
export interface CalendarEventRecord {
  id: string;
  groupId: string;
  title: string;
  description: string | null;
  type: string;
  location: string | null;
  externalLink: string | null;
  meetingId: string | null;
  startAt: string;
  durationMinutes: number;
  color: string;
  timezone: string;
  rrule: string | null;
  createdById: string | null;
  createdAt: string;
  updatedAt: string;
}

/** POST /api/events body (and the writable subset of PATCH). The backend
 *  still has a `location` column (see CalendarOccurrence/CalendarEventRecord
 *  above) but the simplified form no longer displays or collects it, so it's
 *  intentionally absent here — create/update requests simply omit the field
 *  (the API treats a missing `location` as "leave/set null"). */
export interface EventFormFields {
  title: string;
  description: string | null;
  type: string;
  groupId: string;
  start: string;
  durationMinutes: number;
  color: string;
  timezone: string;
  rrule: string | null;
  externalLink: string | null;
  /** Optional linked internal meeting (backend validates same-group linkage). */
  meetingId: string | null;
}
