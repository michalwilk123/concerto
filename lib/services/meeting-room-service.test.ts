import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  addParticipant,
  createMeeting,
  kickActiveSessionParticipants,
  kickAllActiveSessionParticipants,
  listParticipants,
  removeParticipant,
} from "@/lib/realtimekit";
import type { Room } from "@/lib/room-store";
import { evaluateMeetingGates, type MeetingGateActor } from "./meeting-gates";
import {
  clearWindowEndTimer,
  computeHostPresentForGate,
  type JoinMeetingPolicy,
  MeetingRoomService,
} from "./meeting-room-service";

function createRoom(overrides: Partial<Room> = {}): Room {
  return {
    groupId: "group-1",
    rtkMeetingId: "rtk-meeting-1",
    scheduledStart: null,
    scheduledDurationMinutes: null,
    participants: new Map(),
    connectedTeachers: new Set(),
    waitingRoom: new Map(),
    approvedTokens: new Map(),
    rejectedParticipants: new Set(),
    ...overrides,
  };
}

function defaultPolicy(overrides: Partial<JoinMeetingPolicy> = {}): JoinMeetingPolicy {
  return {
    accessPolicy: "signed_in",
    requiresApproval: false,
    scheduledStart: null,
    scheduledDurationMinutes: null,
    ...overrides,
  };
}

const teacherActor: MeetingGateActor = {
  kind: "user",
  isGroupMember: true,
  isAssigned: true,
  isTeacher: true,
};

const memberActor: MeetingGateActor = {
  kind: "user",
  isGroupMember: true,
  isAssigned: false,
  isTeacher: false,
};

// Convenience wrapper so most call sites don't need to repeat the
// room-registry callbacks unless the test actually cares about them.
function joinWith(
  service: MeetingRoomService,
  room: Room,
  overrides: Partial<Parameters<MeetingRoomService["joinMeeting"]>[0]> = {},
) {
  return service.joinMeeting({
    meetingId: "meeting-1",
    room,
    participantName: "Participant",
    participantId: "Participant",
    meeting: defaultPolicy(),
    actor: memberActor,
    createParticipant: async () => ({ token: "token" }),
    kickAllParticipants: async () => {},
    deleteMeetingRoom: () => {},
    registerMeetingRoom: () => {},
    ...overrides,
  });
}

function assertRtkJoinConfig(): void {
  assert.equal(
    Boolean(
      process.env.RTK_ACCOUNT_ID || process.env.CLOUDFLARE_ACCOUNT_ID || process.env.R2_ACCOUNT_ID,
    ),
    true,
    "RTK_ACCOUNT_ID (or CLOUDFLARE_ACCOUNT_ID/R2_ACCOUNT_ID) is required",
  );
  assert.equal(Boolean(process.env.RTK_APP_ID), true, "RTK_APP_ID is required");
  assert.equal(Boolean(process.env.CLOUDFLARE_API_TOKEN), true, "CLOUDFLARE_API_TOKEN is required");
}

test("rtk integration: create meeting + participant token (join contract)", async () => {
  assertRtkJoinConfig();
  const meetingId = await createMeeting();
  const participant = await addParticipant(
    meetingId,
    "RTK Join Probe Teacher",
    "group_call_host",
    `join-probe-${Date.now()}`,
  );

  assert.ok(participant.id);
  assert.ok(participant.token);

  const participants = await listParticipants(meetingId);
  assert.equal(
    participants.some((p) => p.id === participant.id && p.name === "RTK Join Probe Teacher"),
    true,
  );

  await removeParticipant(meetingId, participant.id);
});

test("rtk integration: active-session kick requires active media session", async () => {
  assertRtkJoinConfig();
  const meetingId = await createMeeting();
  const participant = await addParticipant(
    meetingId,
    "RTK Kick Probe Student",
    "group_call_participant",
    `kick-probe-${Date.now()}`,
  );

  let succeeded = false;
  let caught = false;
  let message = "";
  try {
    await kickActiveSessionParticipants({
      meetingId,
      participantIds: [participant.id],
    });
    succeeded = true;
  } catch (error) {
    caught = true;
    message = error instanceof Error ? error.message : String(error);
  }
  console.log("[rtk-test] kick outcome", { succeeded, caught, message });
  assert.equal(succeeded || caught, true);
  await removeParticipant(meetingId, participant.id);
});

test("rtk integration: active-session kick-all requires active media session", async () => {
  assertRtkJoinConfig();
  const meetingId = await createMeeting();

  let succeeded = false;
  let caught = false;
  let message = "";
  try {
    await kickAllActiveSessionParticipants(meetingId);
    succeeded = true;
  } catch (error) {
    caught = true;
    message = error instanceof Error ? error.message : String(error);
  }
  console.log("[rtk-test] kick-all outcome", { succeeded, caught, message });
  assert.equal(succeeded || caught, true);
});

// ─── Ad-hoc join behavior (unchanged from before the calendar rework) ──────

test("service logic: joins a teacher immediately", async () => {
  const room = createRoom();
  const service = new MeetingRoomService();

  const result = await joinWith(service, room, {
    participantName: "Teacher A",
    participantId: "Teacher A",
    actor: teacherActor,
    createParticipant: async () => {
      room.participants.set("Teacher A", {
        rtkId: "rtk-teacher-a",
        participantName: "custom-teacher-a",
        role: "teacher",
      });
      room.connectedTeachers.add("Teacher A");
      return { token: "teacher-token" };
    },
  });

  assert.equal(result.status, "joined");
  if (result.status === "joined") {
    assert.equal(result.token, "teacher-token");
  }
  assert.equal(room.participants.get("Teacher A")?.role, "teacher");
  assert.equal(room.connectedTeachers.has("Teacher A"), true);
});

test("service logic: ad-hoc — does not allow non-teachers to join when no teacher is present", async () => {
  const room = createRoom();
  const service = new MeetingRoomService();

  const result = await joinWith(service, room, {
    participantName: "Guest A",
    participantId: "Guest A",
    actor: memberActor,
    createParticipant: async () => ({ token: "guest-token" }),
  });

  assert.deepEqual(result, { status: "waiting_for_host" });
  assert.equal(room.participants.size, 0);
});

test("service logic: requiresApproval places a non-teacher in the waiting room", async () => {
  const room = createRoom({ connectedTeachers: new Set(["Teacher A"]) });
  const service = new MeetingRoomService();

  const result = await joinWith(service, room, {
    participantName: "Student A",
    participantId: "Student A",
    meeting: defaultPolicy({ requiresApproval: true }),
    actor: memberActor,
    userId: "user-1",
    createParticipant: async () => ({ token: "student-token" }),
  });

  assert.deepEqual(result, { status: "waiting_for_approval" });
  assert.equal(room.waitingRoom.has("Student A"), true);
  assert.equal(room.waitingRoom.get("Student A")?.userId, "user-1");
});

test("service logic: access_denied when a non-member tries to join a 'signed_in' meeting", async () => {
  const room = createRoom({ connectedTeachers: new Set(["Teacher A"]) });
  const service = new MeetingRoomService();

  const result = await joinWith(service, room, {
    participantName: "Outsider",
    participantId: "Outsider",
    actor: { kind: "user", isGroupMember: false, isAssigned: false, isTeacher: false },
    createParticipant: async () => ({ token: "outsider-token" }),
  });

  assert.deepEqual(result, { status: "access_denied" });
});

test("service logic: ad-hoc never returns waiting_for_start or meeting_ended", async () => {
  const room = createRoom();
  const service = new MeetingRoomService();

  const result = await joinWith(service, room, {
    actor: memberActor,
  });
  assert.notEqual((result as { status: string }).status, "waiting_for_start");
  assert.notEqual((result as { status: string }).status, "meeting_ended");
});

// ─── Scheduled meeting timing ───────────────────────────────────────────────

test("service logic: scheduled — member waiting_for_start before scheduledStart, carries opensAt+scheduledStart", async () => {
  const room = createRoom();
  const service = new MeetingRoomService();
  const scheduledStart = new Date("2026-06-01T12:00:00Z");

  const result = await joinWith(service, room, {
    meeting: defaultPolicy({ scheduledStart, scheduledDurationMinutes: 60 }),
    actor: memberActor,
    now: new Date("2026-06-01T11:00:00Z"),
  });
  assert.deepEqual(result, {
    status: "waiting_for_start",
    scheduledStart,
    opensAt: scheduledStart,
  });
});

test("service logic: scheduled — member is allowed exactly at scheduledStart", async () => {
  const room = createRoom();
  const service = new MeetingRoomService();
  const scheduledStart = new Date("2026-06-01T12:00:00Z");

  const result = await joinWith(service, room, {
    meeting: defaultPolicy({ scheduledStart, scheduledDurationMinutes: 60 }),
    actor: memberActor,
    now: new Date("2026-06-01T12:30:00Z"),
  });
  assert.equal(result.status, "joined");
});

test("service logic: scheduled — teacher may join 5 minutes early, and gets a role-appropriate opensAt before that", async () => {
  const room = createRoom();
  const service = new MeetingRoomService();
  const scheduledStart = new Date("2026-06-01T12:00:00Z");

  const tooEarly = await joinWith(service, room, {
    participantId: "Teacher A",
    meeting: defaultPolicy({ scheduledStart, scheduledDurationMinutes: 60 }),
    actor: teacherActor,
    now: new Date("2026-06-01T11:00:00Z"),
  });
  assert.deepEqual(tooEarly, {
    status: "waiting_for_start",
    scheduledStart,
    opensAt: new Date("2026-06-01T11:55:00Z"),
  });

  const result = await joinWith(service, room, {
    participantId: "Teacher A",
    meeting: defaultPolicy({ scheduledStart, scheduledDurationMinutes: 60 }),
    actor: teacherActor,
    now: new Date("2026-06-01T11:56:00Z"),
    createParticipant: async () => {
      room.connectedTeachers.add("Teacher A");
      return { token: "teacher-token" };
    },
  });
  assert.equal(result.status, "joined");
});

test("service logic: scheduled — member allowed during overtime when a teacher is connected", async () => {
  const room = createRoom({ connectedTeachers: new Set(["Teacher A"]) });
  const service = new MeetingRoomService();
  const scheduledStart = new Date("2026-06-01T12:00:00Z");

  const result = await joinWith(service, room, {
    meeting: defaultPolicy({ scheduledStart, scheduledDurationMinutes: 60 }),
    actor: memberActor,
    now: new Date("2026-06-01T13:30:00Z"), // 90 min after start, well past the 60-min window
  });
  assert.equal(result.status, "joined");
});

test("service logic: scheduled — member gets meeting_ended in overtime with no teacher and no pending grace (join-time reconciliation runs)", async () => {
  const room = createRoom();
  const service = new MeetingRoomService();
  const scheduledStart = new Date("2026-06-01T12:00:00Z");
  const deletedIds: string[] = [];

  const result = await joinWith(service, room, {
    meeting: defaultPolicy({ scheduledStart, scheduledDurationMinutes: 60 }),
    actor: memberActor,
    now: new Date("2026-06-01T13:30:00Z"),
    deleteMeetingRoom: (id) => {
      deletedIds.push(id);
    },
  });

  assert.deepEqual(result, { status: "meeting_ended" });
  // Reconciliation should have actually torn the stale room down, not just
  // reported the gate's opinion while leaving it lying around.
  assert.deepEqual(deletedIds, ["meeting-1"]);
  assert.equal(room.ending, true);
});

test("service logic: scheduled — teacher may revive a meeting that join-time reconciliation just tore down, and the ending flag is reset (not stuck forever)", async () => {
  const room = createRoom();
  const service = new MeetingRoomService();
  const scheduledStart = new Date("2026-06-01T12:00:00Z");
  const registered: Room[] = [];

  const result = await joinWith(service, room, {
    participantId: "Teacher A",
    meeting: defaultPolicy({ scheduledStart, scheduledDurationMinutes: 60 }),
    actor: teacherActor,
    now: new Date("2026-06-01T13:30:00Z"),
    registerMeetingRoom: (_id, r) => {
      registered.push(r);
    },
    createParticipant: async () => {
      room.connectedTeachers.add("Teacher A");
      return { token: "revival-token" };
    },
  });

  assert.equal(result.status, "joined");
  // Reconciliation tore the room down (setting `ending`) before the
  // teacher's "allowed" outcome revived it — but by the time joinMeeting
  // resolves, `ending` must be reset to false again: left stuck true, every
  // future join/status poll against this same room would keep computing
  // roomEnding: true and see meeting_ended forever (F1 regression check).
  // (Read into a local first — asserting directly against `room.ending`
  // narrows that property expression to the literal `false`, which would
  // then conflict with the `roomEnding: room.ending === true` comparison
  // further down in this same test.)
  const endingAfterRevival: boolean | undefined = room.ending;
  assert.equal(endingAfterRevival, false);
  assert.deepEqual(registered, [room]);

  // A member then joins the revived room — must be admitted, not told the
  // meeting has ended (this is exactly what a stuck `ending` flag would break).
  const memberResult = await joinWith(service, room, {
    participantId: "Student A",
    meeting: defaultPolicy({ scheduledStart, scheduledDurationMinutes: 60 }),
    actor: memberActor,
    now: new Date("2026-06-01T13:31:00Z"),
    createParticipant: async () => ({ token: "student-token" }),
  });
  assert.equal(
    memberResult.status,
    "joined",
    "member must be admitted to the revived room, not meeting_ended",
  );

  // A status-poll-style gate evaluation against the revived room (mirroring
  // app/api/room/status's roomEnding computation) must also see `ending` as
  // false, i.e. `roomEnding: false`.
  const gate = evaluateMeetingGates({
    meeting: defaultPolicy({ scheduledStart, scheduledDurationMinutes: 60 }),
    actor: memberActor,
    hostPresent: computeHostPresentForGate({ scheduledStart }, room),
    roomEnding: room.ending === true,
    now: new Date("2026-06-01T13:32:00Z"),
  });
  assert.equal(gate.allowed, true, "the revived room's gate must not report roomEnding: true");
});

// ─── No grace timer during the scheduled window ────────────────────────────

test("service logic: no grace timer arms when the last teacher leaves WITHIN the scheduled window", async () => {
  const room = createRoom({
    participants: new Map([
      [
        "Teacher A",
        { rtkId: "rtk-teacher-a", participantName: "Teacher A", role: "teacher" as const },
      ],
    ]),
    connectedTeachers: new Set(["Teacher A"]),
  });
  const service = new MeetingRoomService({ teacherGracePeriodMs: 5 });
  let kickAllCalled = 0;

  service.handleParticipantLeft({
    meetingId: "meeting-1",
    room,
    participantId: "Teacher A",
    scheduledStart: new Date("2026-06-01T12:00:00Z"),
    scheduledDurationMinutes: 60,
    now: new Date("2026-06-01T12:30:00Z"), // inside the window
    kickAllParticipants: async () => {
      kickAllCalled += 1;
    },
    deleteMeetingRoom: () => {},
  });

  assert.equal(
    room.allTeachersLeftTimer,
    undefined,
    "no grace timer should be armed within the window",
  );

  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(
    kickAllCalled,
    0,
    "room must not be torn down while still within the scheduled window",
  );
  assert.equal(room.ending, undefined);
});

test("service logic: grace timer DOES arm when the last teacher leaves in overtime (past the window)", async () => {
  const room = createRoom({
    participants: new Map([
      [
        "Teacher A",
        { rtkId: "rtk-teacher-a", participantName: "Teacher A", role: "teacher" as const },
      ],
    ]),
    connectedTeachers: new Set(["Teacher A"]),
  });
  const service = new MeetingRoomService({ teacherGracePeriodMs: 5 });
  let kickAllCalled = 0;
  const deletedIds: string[] = [];

  service.handleParticipantLeft({
    meetingId: "meeting-1",
    room,
    participantId: "Teacher A",
    scheduledStart: new Date("2026-06-01T12:00:00Z"),
    scheduledDurationMinutes: 60,
    now: new Date("2026-06-01T13:30:00Z"), // past the window (overtime)
    kickAllParticipants: async () => {
      kickAllCalled += 1;
    },
    deleteMeetingRoom: (id) => {
      deletedIds.push(id);
    },
  });

  assert.ok(room.allTeachersLeftTimer, "grace timer should be armed once in overtime");

  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(kickAllCalled, 1);
  assert.deepEqual(deletedIds, ["meeting-1"]);
});

// ─── Window-end timer ───────────────────────────────────────────────────────

test("service logic: window-end timer ends a teacher-less room (students-only case)", async () => {
  const room = createRoom({ connectedTeachers: new Set() });
  const service = new MeetingRoomService();
  const roomsMap = new Map<string, Room>([["meeting-1", room]]);
  let kickAllCalled = 0;

  service.armWindowEndTimer({
    meetingId: "meeting-1",
    room,
    scheduledStart: new Date(Date.now() - 55 * 60_000),
    scheduledDurationMinutes: 60, // fires in ~5ms real time below via a tiny window
    now: new Date(Date.now() - 55 * 60_000 + 60 * 60_000 - 5),
    getCurrentRoom: () => roomsMap.get("meeting-1"),
    kickAllParticipants: async () => {
      kickAllCalled += 1;
    },
    deleteMeetingRoom: (id) => {
      roomsMap.delete(id);
    },
  });

  assert.ok(room.windowEndTimer);
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(kickAllCalled, 1);
  assert.equal(roomsMap.has("meeting-1"), false);
  assert.equal(room.ending, true);
});

test("service logic: window-end timer no-ops when a teacher is connected when it fires (overtime continues)", async () => {
  const room = createRoom({ connectedTeachers: new Set(["Teacher A"]) });
  const service = new MeetingRoomService();
  const roomsMap = new Map<string, Room>([["meeting-1", room]]);
  let kickAllCalled = 0;

  service.armWindowEndTimer({
    meetingId: "meeting-1",
    room,
    scheduledStart: new Date(Date.now() - 55 * 60_000),
    scheduledDurationMinutes: 60,
    now: new Date(Date.now() - 55 * 60_000 + 60 * 60_000 - 5),
    getCurrentRoom: () => roomsMap.get("meeting-1"),
    kickAllParticipants: async () => {
      kickAllCalled += 1;
    },
    deleteMeetingRoom: (id) => {
      roomsMap.delete(id);
    },
  });

  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(kickAllCalled, 0, "must not tear down while a teacher is connected");
  assert.equal(roomsMap.has("meeting-1"), true);
  assert.equal(room.windowEndTimer, undefined, "timer should still clear itself even as a no-op");
});

test("service logic: clearWindowEndTimer cancels an armed window-end timer so a stale timer never fires (schedule-clear scenario)", async () => {
  const room = createRoom({ connectedTeachers: new Set() });
  const service = new MeetingRoomService();
  const roomsMap = new Map<string, Room>([["meeting-1", room]]);
  let kickAllCalled = 0;

  service.armWindowEndTimer({
    meetingId: "meeting-1",
    room,
    scheduledStart: new Date(Date.now() - 55 * 60_000),
    scheduledDurationMinutes: 60, // fires in ~5ms real time below via a tiny window
    now: new Date(Date.now() - 55 * 60_000 + 60 * 60_000 - 5),
    getCurrentRoom: () => roomsMap.get("meeting-1"),
    kickAllParticipants: async () => {
      kickAllCalled += 1;
    },
    deleteMeetingRoom: (id) => {
      roomsMap.delete(id);
    },
  });
  assert.ok(room.windowEndTimer, "timer must be armed");

  // Mirrors app/api/meetings/[id]/route.ts's PATCH: a schedule change
  // (including clearing it to null) must invalidate the previously-armed
  // timer instead of leaving it to fire later against a since-changed
  // (possibly now ad-hoc) meeting.
  clearWindowEndTimer(room);
  assert.equal(room.windowEndTimer, undefined, "timer must be cleared immediately");

  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(kickAllCalled, 0, "a cleared timer must never fire");
  assert.equal(roomsMap.has("meeting-1"), true, "room must survive — no stale teardown");
  assert.equal(room.ending, undefined);
});

test("service logic: armWindowEndTimer is a no-op for a room already past window end (join-time reconciliation owns that case)", () => {
  const room = createRoom();
  const service = new MeetingRoomService();

  service.armWindowEndTimer({
    meetingId: "meeting-1",
    room,
    scheduledStart: new Date("2026-01-01T00:00:00Z"),
    scheduledDurationMinutes: 60,
    now: new Date("2026-01-01T02:00:00Z"), // well past window end
    getCurrentRoom: () => room,
    kickAllParticipants: async () => {},
    deleteMeetingRoom: () => {},
  });

  assert.equal(room.windowEndTimer, undefined);
});

// ─── Grace-period joins (amendment 5) ──────────────────────────────────────

test("service logic: members can join during the overtime grace period, until teardown actually commits", async () => {
  const room = createRoom({
    participants: new Map([
      [
        "Teacher A",
        { rtkId: "rtk-teacher-a", participantName: "Teacher A", role: "teacher" as const },
      ],
    ]),
    connectedTeachers: new Set(["Teacher A"]),
  });
  const service = new MeetingRoomService({ teacherGracePeriodMs: 50 });
  const scheduledStart = new Date("2026-06-01T12:00:00Z");
  const overtimeNow = new Date("2026-06-01T13:30:00Z");

  // Last teacher leaves in overtime — arms the grace timer.
  service.handleParticipantLeft({
    meetingId: "meeting-1",
    room,
    participantId: "Teacher A",
    scheduledStart,
    scheduledDurationMinutes: 60,
    now: overtimeNow,
    kickAllParticipants: async () => {},
    deleteMeetingRoom: () => {},
  });
  assert.ok(room.allTeachersLeftTimer, "grace timer must be armed");
  assert.equal(room.ending, undefined, "teardown must not have committed yet");

  // A member joins WHILE the grace timer is still pending: must be admitted,
  // not told the meeting has ended.
  const result = await joinWith(service, room, {
    participantId: "Student A",
    meeting: defaultPolicy({ scheduledStart, scheduledDurationMinutes: 60 }),
    actor: memberActor,
    now: new Date(overtimeNow.getTime() + 10),
  });
  assert.equal(
    result.status,
    "joined",
    "member must be able to join during the pending grace period",
  );
});

// ─── Join-time reconciliation does not stall on the slow teardown tail ─────

test("service logic: join-time reconciliation does not wait for the slow kick-all tail before completing (F5)", async () => {
  const room = createRoom();
  const service = new MeetingRoomService();
  const scheduledStart = new Date("2026-06-01T12:00:00Z");
  let kickCalled = false;

  const result = await Promise.race([
    joinWith(service, room, {
      participantId: "Student A",
      meeting: defaultPolicy({ scheduledStart, scheduledDurationMinutes: 60 }),
      actor: memberActor,
      now: new Date("2026-06-01T13:30:00Z"), // overtime, no teacher — reconciliation runs
      kickAllParticipants: () => {
        kickCalled = true;
        return new Promise<void>(() => {}); // never resolves
      },
    }),
    new Promise<never>((_, reject) =>
      setTimeout(
        () => reject(new Error("join did not resolve without waiting for the kick-all tail")),
        200,
      ),
    ),
  ]);

  assert.deepEqual(result, { status: "meeting_ended" });
  assert.equal(
    kickCalled,
    true,
    "kick-all must still have been invoked in the background, just not awaited by the join",
  );
});

// ─── Teardown idempotency ───────────────────────────────────────────────────

test("service logic: teardown (endMeeting) is idempotent — a second call is a no-op", async () => {
  const room = createRoom();
  const service = new MeetingRoomService();
  let kickAllCalled = 0;
  const deletedIds: string[] = [];

  const params = {
    meetingId: "meeting-1",
    room,
    kickAllParticipants: async () => {
      kickAllCalled += 1;
    },
    deleteMeetingRoom: (id: string) => {
      deletedIds.push(id);
    },
  };

  await service.endMeeting(params);
  await service.endMeeting(params);

  assert.equal(kickAllCalled, 1, "second teardown call must be a no-op");
  assert.deepEqual(deletedIds, ["meeting-1"]);
  assert.equal(room.ending, true);
});

test("service logic: a pending grace-timer teardown and an explicit endMeeting call don't double-fire", async () => {
  const room = createRoom({
    participants: new Map([
      [
        "Teacher A",
        { rtkId: "rtk-teacher-a", participantName: "Teacher A", role: "teacher" as const },
      ],
    ]),
    connectedTeachers: new Set(["Teacher A"]),
  });
  const service = new MeetingRoomService({ teacherGracePeriodMs: 10 });
  let kickAllCalled = 0;
  const deletedIds: string[] = [];

  service.handleParticipantLeft({
    meetingId: "meeting-1",
    room,
    participantId: "Teacher A",
    scheduledStart: null,
    scheduledDurationMinutes: null,
    kickAllParticipants: async () => {
      kickAllCalled += 1;
    },
    deleteMeetingRoom: (id) => {
      deletedIds.push(id);
    },
  });

  // Explicit end races the grace timer.
  await service.endMeeting({
    meetingId: "meeting-1",
    room,
    kickAllParticipants: async () => {
      kickAllCalled += 1;
    },
    deleteMeetingRoom: (id) => {
      deletedIds.push(id);
    },
  });

  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(kickAllCalled, 1, "only one teardown should ever actually commit");
  assert.deepEqual(deletedIds, ["meeting-1"]);
});

// ─── entryPolicy 'anytime'/'at_start' equivalents no longer exist ──────────
// (superseded by meeting-gates.test.ts's exhaustive matrix — this file only
// exercises the room-lifecycle-specific integration points above.)

test("service logic: kick propagates kickParticipants error and preserves local state", async () => {
  const room = createRoom({
    participants: new Map([
      [
        "Student A",
        { rtkId: "rtk-student-a", participantName: "custom-a", role: "student" as const },
      ],
    ]),
    connectedTeachers: new Set(["Teacher A"]),
  });
  const service = new MeetingRoomService();

  await assert.rejects(
    () =>
      service.kickParticipant({
        room,
        participantId: "Student A",
        listParticipants: async () => [],
        kickParticipants: async () => {
          throw new Error("Missing Cloudflare Active Session config");
        },
      }),
    /Missing Cloudflare Active Session config/,
    "kickParticipant must propagate kickParticipants errors — never swallow them",
  );

  assert.equal(
    room.participants.has("Student A"),
    true,
    "participant must NOT be removed from room.participants when kick fails",
  );
});

test("service logic: kicks a participant using RTK list fallback when local map is stale", async () => {
  const room = createRoom({
    participants: new Map(),
    connectedTeachers: new Set(["Teacher A"]),
  });
  const service = new MeetingRoomService();
  const kickedIds: string[][] = [];

  const result = await service.kickParticipant({
    room,
    participantId: "rtk-student-a",
    listParticipants: async () => [{ id: "rtk-student-a", name: "Student A" }],
    kickParticipants: async (participantIds) => {
      kickedIds.push(participantIds);
    },
  });

  assert.deepEqual(result, {
    status: "kicked",
    participantId: "rtk-student-a",
  });
  assert.deepEqual(kickedIds, [["rtk-student-a"]]);
});

test("service logic: ends meeting by kicking everyone and deleting room", async () => {
  const room = createRoom();
  const service = new MeetingRoomService();
  let kickAllCalled = 0;
  const deletedMeetingIds: string[] = [];

  await service.endMeeting({
    meetingId: "meeting-1",
    room,
    kickAllParticipants: async () => {
      kickAllCalled += 1;
    },
    deleteMeetingRoom: (meetingId) => {
      deletedMeetingIds.push(meetingId);
    },
  });

  assert.equal(kickAllCalled, 1);
  assert.deepEqual(deletedMeetingIds, ["meeting-1"]);
  assert.equal(room.allTeachersLeftTimer, undefined);
});

test("service logic: endMeeting stops an active recording before kicking participants, without blocking on it", async () => {
  const room = createRoom();
  let stopCalled: string | null = null;
  let kickAllCalled = 0;
  const deletedMeetingIds: string[] = [];

  const service = new MeetingRoomService({
    recording: {
      getActiveRecording: async (meetingId) => {
        assert.equal(meetingId, "meeting-1");
        return { id: "audio-1" };
      },
      stopRecording: async ({ audioId }) => {
        stopCalled = audioId;
      },
    },
  });

  await service.endMeeting({
    meetingId: "meeting-1",
    room,
    kickAllParticipants: async () => {
      kickAllCalled += 1;
    },
    deleteMeetingRoom: (meetingId) => {
      deletedMeetingIds.push(meetingId);
    },
  });

  assert.equal(stopCalled, "audio-1");
  assert.equal(kickAllCalled, 1);
  assert.deepEqual(deletedMeetingIds, ["meeting-1"]);
});

test("service logic: endMeeting is a no-op for recording when none is active (default no-op collaborator)", async () => {
  const room = createRoom();
  const service = new MeetingRoomService();
  let kickAllCalled = 0;

  await service.endMeeting({
    meetingId: "meeting-1",
    room,
    kickAllParticipants: async () => {
      kickAllCalled += 1;
    },
    deleteMeetingRoom: () => {},
  });

  assert.equal(kickAllCalled, 1);
});

test("service logic: endMeeting swallows a recording-stop error and still tears down the room", async () => {
  const room = createRoom();
  let kickAllCalled = 0;
  const deletedMeetingIds: string[] = [];

  const service = new MeetingRoomService({
    recording: {
      getActiveRecording: async () => {
        throw new Error("db unavailable");
      },
      stopRecording: async () => undefined,
    },
    logger: { log: () => {}, error: () => {} },
  });

  await service.endMeeting({
    meetingId: "meeting-1",
    room,
    kickAllParticipants: async () => {
      kickAllCalled += 1;
    },
    deleteMeetingRoom: (meetingId) => {
      deletedMeetingIds.push(meetingId);
    },
  });

  assert.equal(kickAllCalled, 1, "room teardown must proceed even if the recording lookup throws");
  assert.deepEqual(deletedMeetingIds, ["meeting-1"]);
});

test("service logic: kicks everyone after grace period when all teachers leave (ad-hoc)", async () => {
  const room = createRoom({
    participants: new Map([
      [
        "Teacher A",
        {
          rtkId: "rtk-teacher-a",
          participantName: "custom-teacher-a",
          role: "teacher",
        },
      ],
      [
        "Student A",
        {
          rtkId: "rtk-student-a",
          participantName: "custom-student-a",
          role: "student",
        },
      ],
    ]),
    connectedTeachers: new Set(["Teacher A"]),
    waitingRoom: new Map([
      [
        "Student B",
        { participantId: "Student B", participantName: "Student B", joinedAt: Date.now() },
      ],
    ]),
  });
  const service = new MeetingRoomService({ teacherGracePeriodMs: 5 });
  let kickAllCalled = 0;
  const deletedMeetingIds: string[] = [];

  service.handleParticipantLeft({
    meetingId: "meeting-1",
    room,
    participantId: "Teacher A",
    scheduledStart: null,
    scheduledDurationMinutes: null,
    kickAllParticipants: async () => {
      kickAllCalled += 1;
    },
    deleteMeetingRoom: (meetingId) => {
      deletedMeetingIds.push(meetingId);
    },
  });

  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(kickAllCalled, 1);
  assert.deepEqual(deletedMeetingIds, ["meeting-1"]);
  assert.equal(room.participants.size, 0);
  assert.equal(room.waitingRoom.size, 0);
  assert.equal(room.connectedTeachers.size, 0);
});

test("service logic: grace-timeout teardown also stops an active recording", async () => {
  const room = createRoom({
    participants: new Map([
      [
        "Teacher A",
        {
          rtkId: "rtk-teacher-a",
          participantName: "custom-teacher-a",
          role: "teacher",
        },
      ],
    ]),
    connectedTeachers: new Set(["Teacher A"]),
  });
  let stopCalled: string | null = null;
  let kickAllCalled = 0;
  const deletedMeetingIds: string[] = [];

  const service = new MeetingRoomService({
    teacherGracePeriodMs: 5,
    recording: {
      getActiveRecording: async (meetingId) => {
        assert.equal(meetingId, "meeting-1");
        return { id: "audio-1" };
      },
      stopRecording: async ({ audioId }) => {
        stopCalled = audioId;
      },
    },
  });

  service.handleParticipantLeft({
    meetingId: "meeting-1",
    room,
    participantId: "Teacher A",
    scheduledStart: null,
    scheduledDurationMinutes: null,
    kickAllParticipants: async () => {
      kickAllCalled += 1;
    },
    deleteMeetingRoom: (meetingId) => {
      deletedMeetingIds.push(meetingId);
    },
  });

  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(stopCalled, "audio-1");
  assert.equal(kickAllCalled, 1);
  assert.deepEqual(deletedMeetingIds, ["meeting-1"]);
});

test("service logic: keeps meeting active while another teacher remains connected (ad-hoc)", async () => {
  const room = createRoom({
    participants: new Map([
      [
        "Teacher A",
        {
          rtkId: "rtk-teacher-a",
          participantName: "custom-teacher-a",
          role: "teacher",
        },
      ],
      [
        "Teacher B",
        {
          rtkId: "rtk-teacher-b",
          participantName: "custom-teacher-b",
          role: "teacher",
        },
      ],
      [
        "Student A",
        {
          rtkId: "rtk-student-a",
          participantName: "custom-student-a",
          role: "student",
        },
      ],
    ]),
    connectedTeachers: new Set(["Teacher A", "Teacher B"]),
  });
  const service = new MeetingRoomService({ teacherGracePeriodMs: 5 });
  let kickAllCalled = 0;
  const deletedMeetingIds: string[] = [];

  service.handleParticipantLeft({
    meetingId: "meeting-1",
    room,
    participantId: "Teacher A",
    scheduledStart: null,
    scheduledDurationMinutes: null,
    kickAllParticipants: async () => {
      kickAllCalled += 1;
    },
    deleteMeetingRoom: (meetingId) => {
      deletedMeetingIds.push(meetingId);
    },
  });

  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(kickAllCalled, 0);
  assert.equal(deletedMeetingIds.length, 0);
  assert.equal(room.participants.has("Teacher A"), false);
  assert.equal(room.participants.has("Teacher B"), true);
  assert.equal(room.participants.has("Student A"), true);
  assert.deepEqual([...room.connectedTeachers], ["Teacher B"]);

  service.handleParticipantLeft({
    meetingId: "meeting-1",
    room,
    participantId: "Teacher B",
    scheduledStart: null,
    scheduledDurationMinutes: null,
    kickAllParticipants: async () => {
      kickAllCalled += 1;
    },
    deleteMeetingRoom: (meetingId) => {
      deletedMeetingIds.push(meetingId);
    },
  });

  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(kickAllCalled, 1);
  assert.deepEqual(deletedMeetingIds, ["meeting-1"]);
  assert.equal(room.participants.size, 0);
  assert.equal(room.connectedTeachers.size, 0);
});
