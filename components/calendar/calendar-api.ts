import type { CalendarEventRecord, CalendarOccurrence, EditScope, EventFormFields } from "./types";

async function throwFromResponse(response: Response, fallback: string): Promise<never> {
  const error = await response.json().catch(() => null);
  throw new Error(error?.error || fallback);
}

export const calendarApi = {
  /** Fetches the full stored event row (incl. rrule/timezone), for pre-filling
   *  the edit form's recurrence controls — the feed (fetchFeed) never exposes
   *  the raw rrule string. */
  async get(eventId: string): Promise<CalendarEventRecord> {
    const response = await fetch(`/api/events/${eventId}`);
    if (!response.ok) return throwFromResponse(response, "Failed to load event");
    return response.json();
  },

  async fetchFeed(groupId: string, from: Date, to: Date): Promise<CalendarOccurrence[]> {
    const params = new URLSearchParams({
      groupId,
      from: from.toISOString(),
      to: to.toISOString(),
    });
    const response = await fetch(`/api/calendar?${params}`);
    if (!response.ok) return throwFromResponse(response, "Failed to load calendar");
    return response.json();
  },

  async create(fields: EventFormFields): Promise<unknown> {
    const response = await fetch("/api/events", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(fields),
    });
    if (!response.ok) return throwFromResponse(response, "Failed to create event");
    return response.json();
  },

  async update(
    eventId: string,
    scope: EditScope,
    occurrenceStart: string | undefined,
    // Scope "this" only overrides a subset of fields (see updateThis in
    // lib/services/calendar-service.ts) — Partial<> lets each call site send
    // just what applies to the resolved scope.
    fields: Partial<EventFormFields>,
  ): Promise<unknown> {
    const response = await fetch(`/api/events/${eventId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope, occurrenceStart, ...fields }),
    });
    if (!response.ok) return throwFromResponse(response, "Failed to update event");
    return response.json();
  },

  async remove(
    eventId: string,
    scope: EditScope,
    occurrenceStart: string | undefined,
  ): Promise<unknown> {
    const response = await fetch(`/api/events/${eventId}`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope, occurrenceStart }),
    });
    if (!response.ok) return throwFromResponse(response, "Failed to delete event");
    return response.json();
  },
};
