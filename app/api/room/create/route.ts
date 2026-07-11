import { and, eq, inArray } from "drizzle-orm";
import { IANAZone } from "luxon";
import { nanoid } from "nanoid";
import { type NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { groupMember, meeting, meetingParticipant } from "@/db/schema";
import { armWindowEndTimerIfScheduled } from "@/lib/api-helpers";
import { requireGroupTeacher } from "@/lib/auth-helpers";
import { createEmptyRoom, rooms } from "@/lib/room-store";
import type { AccessPolicy } from "@/lib/services/meeting-gates";

const ACCESS_POLICIES: AccessPolicy[] = ["link", "signed_in", "assigned"];
const MIN_DURATION_MINUTES = 15;
const MAX_DURATION_MINUTES = 1440;

function parseIsoDate(value: unknown, field: string): { value: Date | null; error?: string } {
  if (value === undefined || value === null) return { value: null };
  if (typeof value !== "string")
    return { value: null, error: `${field} must be an ISO date string` };
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return { value: null, error: `${field} must be a valid ISO date string` };
  }
  return { value: parsed };
}

export async function POST(request: NextRequest) {
  const body = await request.json();
  const {
    displayName,
    groupId,
    requiresApproval = false,
    scheduleTimezone,
    participantUserIds,
  } = body;

  if (!groupId) {
    return NextResponse.json({ error: "groupId is required" }, { status: 400 });
  }

  // Backward compat: legacy clients may still send `isPublic` instead of `accessPolicy`.
  let accessPolicy: AccessPolicy = body.accessPolicy;
  if (accessPolicy === undefined) {
    accessPolicy = body.isPublic === true ? "link" : "signed_in";
  }
  if (!ACCESS_POLICIES.includes(accessPolicy)) {
    return NextResponse.json({ error: "Invalid accessPolicy" }, { status: 400 });
  }

  // `entryPolicy` is silently ignored for backward compat — the two
  // behaviors it used to select are now hardcoded by presence/absence of a
  // schedule (see lib/services/meeting-gates.ts).

  if (typeof requiresApproval !== "boolean") {
    return NextResponse.json({ error: "requiresApproval must be a boolean" }, { status: 400 });
  }

  const { value: scheduledStart, error: startError } = parseIsoDate(
    body.scheduledStart,
    "scheduledStart",
  );
  if (startError) return NextResponse.json({ error: startError }, { status: 400 });

  let scheduledDurationMinutes: number | null = null;
  if (scheduledStart) {
    if (body.scheduledDurationMinutes === undefined || body.scheduledDurationMinutes === null) {
      scheduledDurationMinutes = 60;
    } else if (
      typeof body.scheduledDurationMinutes !== "number" ||
      !Number.isInteger(body.scheduledDurationMinutes) ||
      body.scheduledDurationMinutes < MIN_DURATION_MINUTES ||
      body.scheduledDurationMinutes > MAX_DURATION_MINUTES
    ) {
      return NextResponse.json(
        {
          error: `scheduledDurationMinutes must be an integer between ${MIN_DURATION_MINUTES} and ${MAX_DURATION_MINUTES}`,
        },
        { status: 400 },
      );
    } else {
      scheduledDurationMinutes = body.scheduledDurationMinutes;
    }
  } else if (
    body.scheduledDurationMinutes !== undefined &&
    body.scheduledDurationMinutes !== null
  ) {
    return NextResponse.json(
      { error: "scheduledDurationMinutes can only be set together with scheduledStart" },
      { status: 400 },
    );
  }

  if (scheduledStart) {
    if (typeof scheduleTimezone !== "string" || !IANAZone.isValidZone(scheduleTimezone)) {
      return NextResponse.json(
        {
          error:
            "scheduleTimezone is required and must be a valid IANA zone when scheduledStart is set",
        },
        { status: 400 },
      );
    }
  } else if (scheduleTimezone !== undefined && scheduleTimezone !== null) {
    return NextResponse.json(
      { error: "scheduleTimezone can only be set together with scheduledStart" },
      { status: 400 },
    );
  }

  let participantIds: string[] = [];
  if (participantUserIds !== undefined) {
    if (
      !Array.isArray(participantUserIds) ||
      participantUserIds.some((id) => typeof id !== "string")
    ) {
      return NextResponse.json(
        { error: "participantUserIds must be an array of strings" },
        { status: 400 },
      );
    }
    participantIds = [...new Set(participantUserIds)];
  }

  const { error, session } = await requireGroupTeacher(groupId);
  if (error) return error;

  if (participantIds.length > 0) {
    const members = await db
      .select({ userId: groupMember.userId })
      .from(groupMember)
      .where(and(eq(groupMember.groupId, groupId), inArray(groupMember.userId, participantIds)));
    const memberIds = new Set(members.map((m) => m.userId));
    const invalid = participantIds.filter((id) => !memberIds.has(id));
    if (invalid.length > 0) {
      return NextResponse.json(
        { error: `participantUserIds must all be members of the group: ${invalid.join(", ")}` },
        { status: 400 },
      );
    }
  }

  const creatorName = displayName || session?.user.name;
  const dbMeetingId = nanoid();
  const meetingName = `${creatorName || "Meeting"}'s meeting`;

  try {
    await db.transaction(async (tx) => {
      await tx.insert(meeting).values({
        id: dbMeetingId,
        name: meetingName,
        groupId,
        accessPolicy,
        requiresApproval,
        scheduledStart,
        scheduledDurationMinutes,
        scheduleTimezone: scheduledStart ? scheduleTimezone : null,
      });

      if (participantIds.length > 0) {
        await tx
          .insert(meetingParticipant)
          .values(
            participantIds.map((userId) => ({ id: nanoid(), meetingId: dbMeetingId, userId })),
          );
      }
    });
  } catch (err) {
    console.error("[room/create] Failed to persist meeting:", err);
    return NextResponse.json({ error: "Failed to create meeting" }, { status: 500 });
  }

  const newRoom = createEmptyRoom(groupId, null, scheduledStart, scheduledDurationMinutes);
  rooms.set(dbMeetingId, newRoom);
  armWindowEndTimerIfScheduled(dbMeetingId, newRoom, scheduledStart, scheduledDurationMinutes);

  console.log(
    `[room/create] Room created: meetingId=${dbMeetingId}, creator=${creatorName}, groupId=${groupId}`,
  );

  return NextResponse.json({ success: true, meetingId: dbMeetingId });
}
