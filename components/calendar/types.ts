// Client-side mirror of the calendar event shapes served by the Phase 1 backend
// (lib/services/calendar-service.ts / app/api/calendar/route.ts). Duplicated here
// instead of imported because the service module pulls in server-only code (db
// driver) that must never reach the client bundle.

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

export type CalendarSource = "group_event" | "general_event" | "meeting";

export type AccessPolicy = "link" | "signed_in" | "assigned";
export type EntryPolicy = "after_host" | "at_start" | "anytime";
export type EditScope = "this" | "following" | "all";

/** One expanded occurrence as returned by GET /api/calendar. */
export interface CalendarOccurrence {
  eventId: string;
  // ISO instant — the ORIGINAL (un-overridden) start of this occurrence. Stable
  // key used to address a single occurrence for scoped edits/deletes.
  occurrenceStart: string;
  start: string;
  end: string;
  title: string;
  description: string | null;
  // One of CalendarEventType for group_event/general_event, or "meeting".
  type: string;
  location: string | null;
  externalLink: string | null;
  meetingId: string | null;
  isAllDay: boolean;
  isRecurring: boolean;
  timezone: string | null;
  groupId: string | null;
  source: CalendarSource;
  // Only present when source === "meeting".
  accessPolicy?: AccessPolicy;
  entryPolicy?: EntryPolicy;
  requiresApproval?: boolean;
}

/**
 * The raw calendarEvent DB row as returned by GET /api/events/[id] (JSON —
 * dates arrive as ISO strings). Used only to pre-fill the edit form's
 * recurrence controls (rrule/timezone); the feed (GET /api/calendar) never
 * exposes the raw rrule string.
 */
export interface CalendarEventRecord {
  id: string;
  groupId: string | null;
  title: string;
  description: string | null;
  type: string;
  location: string | null;
  externalLink: string | null;
  meetingId: string | null;
  isAllDay: boolean;
  startAt: string;
  endAt: string;
  timezone: string;
  rrule: string | null;
  createdById: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EventFormFields {
  title: string;
  description: string | null;
  type: CalendarEventType;
  groupId: string | null;
  isAllDay: boolean;
  start: string;
  end: string;
  timezone: string;
  rrule: string | null;
  /** No location input in the simplified form (EventFormModal) — omitted
   *  entirely from create/update payloads rather than sent as null, so an
   *  existing event's location (set before this simplification) is left
   *  untouched by an update. Optional here purely so TypeScript allows the
   *  key to be left out of both calendarApi.create's argument and the
   *  Partial<EventFormFields> update payload. */
  location?: string | null;
  externalLink: string | null;
  /** Optional linked internal meeting (group events only; backend rejects it
   *  on general events and validates same-group linkage). */
  meetingId?: string | null;
}
