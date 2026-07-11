import { and, eq, isNotNull } from "drizzle-orm";
import { type NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { meeting } from "@/db/schema";
import { requireGroupMember } from "@/lib/auth-helpers";
import {
  clampWindow,
  DEFAULT_EVENT_COLOR,
  getExpandedGroupEvents,
} from "@/lib/services/calendar-service";

// Default duration used to display a scheduled meeting on the calendar when
// it has no explicit scheduledDurationMinutes.
const DEFAULT_MEETING_DISPLAY_DURATION_MINUTES = 60;

export async function GET(request: NextRequest) {
  const groupId = request.nextUrl.searchParams.get("groupId");
  if (!groupId) {
    return NextResponse.json({ error: "groupId is required" }, { status: 400 });
  }

  const fromParam = request.nextUrl.searchParams.get("from");
  const toParam = request.nextUrl.searchParams.get("to");
  if (!fromParam || !toParam) {
    return NextResponse.json({ error: "from and to are required" }, { status: 400 });
  }

  const from = new Date(fromParam);
  const to = new Date(toParam);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
    return NextResponse.json(
      { error: "from and to must be valid ISO date strings" },
      { status: 400 },
    );
  }

  let window: { from: Date; to: Date };
  try {
    window = clampWindow(from, to);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: message }, { status: 400 });
  }

  const { error } = await requireGroupMember(groupId);
  if (error) return error;

  try {
    const [eventOccurrences, scheduledMeetings] = await Promise.all([
      getExpandedGroupEvents(groupId, window.from, window.to),
      db
        .select()
        .from(meeting)
        .where(and(eq(meeting.groupId, groupId), isNotNull(meeting.scheduledStart))),
    ]);

    const meetingOccurrences = scheduledMeetings
      .map((m) => {
        const start = m.scheduledStart as Date;
        const durationMinutes =
          m.scheduledDurationMinutes ?? DEFAULT_MEETING_DISPLAY_DURATION_MINUTES;
        const end = new Date(start.getTime() + durationMinutes * 60_000);
        return {
          eventId: m.id,
          occurrenceStart: start,
          start,
          end,
          durationMinutes,
          color: DEFAULT_EVENT_COLOR,
          title: m.name,
          description: null,
          type: "meeting",
          location: null,
          externalLink: null,
          meetingId: m.id,
          isRecurring: false,
          timezone: m.scheduleTimezone,
          groupId: m.groupId,
          source: "meeting" as const,
          accessPolicy: m.accessPolicy,
          requiresApproval: m.requiresApproval,
        };
      })
      .filter(
        (occ) =>
          occ.start.getTime() < window.to.getTime() && occ.end.getTime() > window.from.getTime(),
      );

    const combined = [...eventOccurrences, ...meetingOccurrences].sort(
      (a, b) => a.start.getTime() - b.start.getTime(),
    );

    return NextResponse.json(combined);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("Failed to build calendar feed:", message);
    return NextResponse.json(
      { error: `Failed to build calendar feed: ${message}` },
      { status: 500 },
    );
  }
}
