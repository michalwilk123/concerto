import {
  and,
  eq,
  exists,
  getTableColumns,
  gte,
  inArray,
  isNotNull,
  lt,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { type NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { group, groupMember, meeting, meetingParticipant } from "@/db/schema";
import { requireAuth } from "@/lib/auth-helpers";
import {
  clampWindow,
  DEFAULT_EVENT_COLOR,
  getExpandedEventsForGroups,
} from "@/lib/services/calendar-service";

// Default duration used to display a scheduled meeting on the calendar when
// it has no explicit scheduledDurationMinutes.
const DEFAULT_MEETING_DISPLAY_DURATION_MINUTES = 60;

export async function GET(request: NextRequest) {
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

  const { error, session } = await requireAuth();
  if (error) return error;

  try {
    const memberships =
      session.user.role === "admin"
        ? await db
            .select({ id: group.id, name: group.name, role: sql<string | null>`null` })
            .from(group)
        : await db
            .select({ id: groupMember.groupId, name: group.name, role: groupMember.role })
            .from(groupMember)
            .innerJoin(group, eq(groupMember.groupId, group.id))
            .where(eq(groupMember.userId, session.user.id));
    const groupIds = memberships.map(({ id }) => id);
    const groupNames = new Map(memberships.map(({ id, name }) => [id, name]));
    const teacherGroupIds = memberships
      .filter(({ role }) => role === "teacher")
      .map(({ id }) => id);

    const assignedToUser = and(
      eq(meeting.accessPolicy, "assigned"),
      exists(
        db
          .select({ id: meetingParticipant.id })
          .from(meetingParticipant)
          .where(
            and(
              eq(meetingParticipant.meetingId, meeting.id),
              eq(meetingParticipant.userId, session.user.id),
            ),
          ),
      ),
    ) as SQL;
    const meetingAccessConditions: SQL[] = [assignedToUser];
    if (teacherGroupIds.length > 0) {
      meetingAccessConditions.push(inArray(meeting.groupId, teacherGroupIds));
    }
    if (groupIds.length > 0) {
      meetingAccessConditions.push(
        and(
          inArray(meeting.groupId, groupIds),
          inArray(meeting.accessPolicy, ["link", "signed_in"]),
        ) as SQL,
      );
    }

    const earliestOverlappingMeetingStart = new Date(window.from.getTime() - 1440 * 60_000);
    const scheduledInWindow = and(
      isNotNull(meeting.scheduledStart),
      lt(meeting.scheduledStart, window.to),
      gte(meeting.scheduledStart, earliestOverlappingMeetingStart),
    );
    const meetingWhere =
      session.user.role === "admin"
        ? scheduledInWindow
        : and(scheduledInWindow, or(...meetingAccessConditions));

    const [eventOccurrences, scheduledMeetings] = await Promise.all([
      getExpandedEventsForGroups(groupIds, window.from, window.to),
      db
        .select({ ...getTableColumns(meeting), groupName: group.name })
        .from(meeting)
        .innerJoin(group, eq(meeting.groupId, group.id))
        .where(meetingWhere),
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
          groupName: m.groupName,
          source: "meeting" as const,
          accessPolicy: m.accessPolicy,
          requiresApproval: m.requiresApproval,
        };
      })
      .filter(
        (occ) =>
          occ.start.getTime() < window.to.getTime() && occ.end.getTime() > window.from.getTime(),
      );

    const namedEventOccurrences = eventOccurrences.map((occurrence) => ({
      ...occurrence,
      groupName: groupNames.get(occurrence.groupId) as string,
    }));
    const combined = [...namedEventOccurrences, ...meetingOccurrences].sort(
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
