import { and, eq, inArray } from "drizzle-orm";
import { IANAZone } from "luxon";
import { nanoid } from "nanoid";
import { type NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { audio as audioTable, groupMember, meeting, meetingParticipant } from "@/db/schema";
import { armWindowEndTimerIfScheduled } from "@/lib/api-helpers";
import { requireAdmin, requireGroupMember, requireGroupTeacher } from "@/lib/auth-helpers";
import { rooms } from "@/lib/room-store";
import { deleteObjects } from "@/lib/s3-client";
import { renameLinkedFolderIfPresent } from "@/lib/services/meeting-files-service";
import type { AccessPolicy } from "@/lib/services/meeting-gates";
import { clearWindowEndTimer } from "@/lib/services/meeting-room-service";

const ACCESS_POLICIES: AccessPolicy[] = ["link", "signed_in", "assigned"];
const MIN_DURATION_MINUTES = 15;
const MAX_DURATION_MINUTES = 1440;

async function getParticipantUserIds(meetingId: string): Promise<string[]> {
  const rows = await db
    .select({ userId: meetingParticipant.userId })
    .from(meetingParticipant)
    .where(eq(meetingParticipant.meetingId, meetingId));
  return rows.map((r) => r.userId);
}

export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;

  const [row] = await db.select().from(meeting).where(eq(meeting.id, id)).limit(1);
  if (!row) {
    return NextResponse.json({ error: "Meeting not found" }, { status: 404 });
  }

  const { error } = await requireGroupMember(row.groupId);
  if (error) return error;

  const participantUserIds = await getParticipantUserIds(id);

  return NextResponse.json({ ...row, participantUserIds });
}

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;

  const [row] = await db.select().from(meeting).where(eq(meeting.id, id)).limit(1);
  if (!row) {
    return NextResponse.json({ error: "Meeting not found" }, { status: 404 });
  }

  const body = await request.json();
  const { requiresApproval, name, scheduleTimezone, participantUserIds } = body;
  // `entryPolicy` is silently ignored for backward compat (see room/create).

  // Backward compat: legacy clients may still send `isPublic` instead of `accessPolicy`.
  let accessPolicy: AccessPolicy | undefined = body.accessPolicy;
  if (accessPolicy === undefined && body.isPublic !== undefined) {
    accessPolicy = body.isPublic === true ? "link" : "signed_in";
  }

  if (accessPolicy !== undefined && !ACCESS_POLICIES.includes(accessPolicy)) {
    return NextResponse.json({ error: "Invalid accessPolicy" }, { status: 400 });
  }
  if (requiresApproval !== undefined && typeof requiresApproval !== "boolean") {
    return NextResponse.json({ error: "requiresApproval must be a boolean" }, { status: 400 });
  }
  if (name !== undefined && (typeof name !== "string" || !name.trim())) {
    return NextResponse.json({ error: "name must be a non-empty string" }, { status: 400 });
  }

  // scheduledStart/scheduledDurationMinutes/scheduleTimezone: undefined = leave
  // unchanged, null = clear. Clearing scheduledStart also clears duration +
  // timezone (they're meaningless without a start).
  let scheduledStart: Date | null | undefined;
  if ("scheduledStart" in body) {
    if (body.scheduledStart === null) {
      scheduledStart = null;
    } else {
      const parsed = new Date(body.scheduledStart);
      if (typeof body.scheduledStart !== "string" || Number.isNaN(parsed.getTime())) {
        return NextResponse.json(
          { error: "scheduledStart must be a valid ISO date string" },
          { status: 400 },
        );
      }
      scheduledStart = parsed;
    }
  }

  let scheduledDurationMinutes: number | null | undefined;
  if (scheduledStart === null) {
    scheduledDurationMinutes = null;
  } else if ("scheduledDurationMinutes" in body) {
    if (body.scheduledDurationMinutes === null) {
      scheduledDurationMinutes = null;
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
  }

  const effectiveStart = scheduledStart !== undefined ? scheduledStart : row.scheduledStart;
  if (
    scheduledDurationMinutes !== undefined &&
    scheduledDurationMinutes !== null &&
    !effectiveStart
  ) {
    return NextResponse.json(
      { error: "scheduledDurationMinutes can only be set together with scheduledStart" },
      { status: 400 },
    );
  }
  // A newly-set scheduledStart (with no explicit duration in the same PATCH)
  // defaults to 60 minutes, mirroring create.
  if (scheduledStart && scheduledDurationMinutes === undefined) {
    scheduledDurationMinutes = row.scheduledStart ? undefined : 60;
  }

  let scheduleTimezoneValue: string | null | undefined;
  if (scheduledStart !== undefined) {
    if (scheduledStart === null) {
      scheduleTimezoneValue = null;
    } else {
      const tz = scheduleTimezone ?? row.scheduleTimezone;
      if (typeof tz !== "string" || !IANAZone.isValidZone(tz)) {
        return NextResponse.json(
          {
            error:
              "scheduleTimezone is required and must be a valid IANA zone when scheduledStart is set",
          },
          { status: 400 },
        );
      }
      scheduleTimezoneValue = tz;
    }
  } else if (scheduleTimezone !== undefined) {
    if (scheduleTimezone === null) {
      scheduleTimezoneValue = null;
    } else if (!IANAZone.isValidZone(scheduleTimezone)) {
      return NextResponse.json(
        { error: "scheduleTimezone must be a valid IANA zone" },
        { status: 400 },
      );
    } else if (!row.scheduledStart) {
      return NextResponse.json(
        { error: "scheduleTimezone can only be set together with scheduledStart" },
        { status: 400 },
      );
    } else {
      scheduleTimezoneValue = scheduleTimezone;
    }
  }

  let participantIds: string[] | undefined;
  if (participantUserIds !== undefined) {
    if (
      !Array.isArray(participantUserIds) ||
      participantUserIds.some((pid) => typeof pid !== "string")
    ) {
      return NextResponse.json(
        { error: "participantUserIds must be an array of strings" },
        { status: 400 },
      );
    }
    participantIds = [...new Set(participantUserIds)];
  }

  if (
    accessPolicy === undefined &&
    requiresApproval === undefined &&
    name === undefined &&
    scheduledStart === undefined &&
    scheduledDurationMinutes === undefined &&
    scheduleTimezoneValue === undefined &&
    participantIds === undefined
  ) {
    return NextResponse.json({ error: "No fields to update" }, { status: 400 });
  }

  const { error } = await requireGroupTeacher(row.groupId);
  if (error) return error;
  if (name !== undefined) {
    const { error: adminError } = await requireAdmin();
    if (adminError) return adminError;
  }

  if (participantIds && participantIds.length > 0) {
    const members = await db
      .select({ userId: groupMember.userId })
      .from(groupMember)
      .where(
        and(eq(groupMember.groupId, row.groupId), inArray(groupMember.userId, participantIds)),
      );
    const memberIds = new Set(members.map((m) => m.userId));
    const invalid = participantIds.filter((pid) => !memberIds.has(pid));
    if (invalid.length > 0) {
      return NextResponse.json(
        { error: `participantUserIds must all be members of the group: ${invalid.join(", ")}` },
        { status: 400 },
      );
    }
  }

  const updateData: Record<string, boolean | string | Date | number | null> = {};
  if (accessPolicy !== undefined) updateData.accessPolicy = accessPolicy;
  if (requiresApproval !== undefined) updateData.requiresApproval = requiresApproval;
  if (name !== undefined) updateData.name = name.trim();
  if (scheduledStart !== undefined) updateData.scheduledStart = scheduledStart;
  if (scheduledDurationMinutes !== undefined)
    updateData.scheduledDurationMinutes = scheduledDurationMinutes;
  if (scheduleTimezoneValue !== undefined) updateData.scheduleTimezone = scheduleTimezoneValue;

  const updated = await db.transaction(async (tx) => {
    let updatedRow = row;
    if (Object.keys(updateData).length > 0) {
      [updatedRow] = await tx.update(meeting).set(updateData).where(eq(meeting.id, id)).returning();
    }
    if (participantIds !== undefined) {
      await tx.delete(meetingParticipant).where(eq(meetingParticipant.meetingId, id));
      if (participantIds.length > 0) {
        await tx
          .insert(meetingParticipant)
          .values(participantIds.map((userId) => ({ id: nanoid(), meetingId: id, userId })));
      }
    }
    return updatedRow;
  });

  if (name !== undefined) {
    await renameLinkedFolderIfPresent(id, name.trim());
  }

  // Scheduling fields were touched by this PATCH (set, changed, OR cleared
  // to null) — sync the in-memory room's cached schedule (Room.scheduledStart
  // /scheduledDurationMinutes, read by the status routes + webhook instead of
  // re-querying the DB) and its window-end timer, if a room exists.
  //
  // The timer is always cleared first, unconditionally: a schedule CLEAR
  // (scheduledStart: null) leaves `updated.scheduledStart` falsy, so the old
  // "only touch the timer when updated.scheduledStart is truthy" check never
  // cleared a timer armed against the meeting's previous schedule — it would
  // fire later and tear down what is now an ad-hoc meeting. Re-arming then
  // only happens when the meeting still has a schedule after this PATCH.
  if (scheduledStart !== undefined || scheduledDurationMinutes !== undefined) {
    const existingRoom = rooms.get(id);
    if (existingRoom) {
      existingRoom.scheduledStart = updated.scheduledStart;
      existingRoom.scheduledDurationMinutes = updated.scheduledDurationMinutes;
      clearWindowEndTimer(existingRoom);
      if (updated.scheduledStart) {
        armWindowEndTimerIfScheduled(
          id,
          existingRoom,
          updated.scheduledStart,
          updated.scheduledDurationMinutes,
        );
      }
    }
  }

  const finalParticipantUserIds = await getParticipantUserIds(id);

  return NextResponse.json({ ...updated, participantUserIds: finalParticipantUserIds });
}

export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;

  const [row] = await db.select().from(meeting).where(eq(meeting.id, id)).limit(1);
  if (!row) {
    return NextResponse.json({ error: "Meeting not found" }, { status: 404 });
  }

  const { error } = await requireGroupTeacher(row.groupId);
  if (error) return error;

  // Audio rows cascade with the meeting, but the R2 objects they point to
  // don't — delete them first so we never orphan bytes in the bucket.
  const audioRows = await db
    .select({ r2Key: audioTable.r2Key, status: audioTable.status })
    .from(audioTable)
    .where(eq(audioTable.meetingId, id));
  if (audioRows.some((audio) => audio.status === "recording" || audio.status === "processing")) {
    return NextResponse.json(
      { error: "This meeting has a recording that is active or finalizing" },
      { status: 409 },
    );
  }
  const audioKeys = audioRows.map((r) => r.r2Key).filter((key): key is string => key !== null);
  if (audioKeys.length > 0) {
    await deleteObjects(audioKeys);
  }

  await db.delete(meeting).where(eq(meeting.id, id));

  return NextResponse.json({ success: true });
}
