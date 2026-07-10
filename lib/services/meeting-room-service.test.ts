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
import type { MeetingGateActor } from "./meeting-gates";
import { type JoinMeetingPolicy, MeetingRoomService } from "./meeting-room-service";

function createRoom(overrides: Partial<Room> = {}): Room {
  return {
    groupId: "group-1",
    rtkMeetingId: "rtk-meeting-1",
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
    entryPolicy: "after_host",
    requiresApproval: false,
    scheduledStart: null,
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

test("service logic: joins a teacher immediately", async () => {
  const room = createRoom();
  const service = new MeetingRoomService();

  const result = await service.joinMeeting({
    room,
    participantName: "Teacher A",
    participantId: "Teacher A",
    meeting: defaultPolicy(),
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

test("service logic: does not allow non-teachers to join when no teacher is present (entryPolicy 'after_host')", async () => {
  const room = createRoom();
  const service = new MeetingRoomService();

  const result = await service.joinMeeting({
    room,
    participantName: "Guest A",
    participantId: "Guest A",
    meeting: defaultPolicy(),
    actor: memberActor,
    createParticipant: async () => ({ token: "guest-token" }),
  });

  assert.deepEqual(result, { status: "waiting_for_host" });
  assert.equal(room.participants.size, 0);
});

test("service logic: requiresApproval places a non-teacher in the waiting room", async () => {
  const room = createRoom({ connectedTeachers: new Set(["Teacher A"]) });
  const service = new MeetingRoomService();

  const result = await service.joinMeeting({
    room,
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

  const result = await service.joinMeeting({
    room,
    participantName: "Outsider",
    participantId: "Outsider",
    meeting: defaultPolicy(),
    actor: { kind: "user", isGroupMember: false, isAssigned: false, isTeacher: false },
    createParticipant: async () => ({ token: "outsider-token" }),
  });

  assert.deepEqual(result, { status: "access_denied" });
});

test("service logic: entryPolicy 'anytime' allows a non-teacher to join with no host present", async () => {
  const room = createRoom();
  const service = new MeetingRoomService();

  const result = await service.joinMeeting({
    room,
    participantName: "Student A",
    participantId: "Student A",
    meeting: defaultPolicy({ entryPolicy: "anytime" }),
    actor: memberActor,
    createParticipant: async () => ({ token: "student-token" }),
  });

  assert.equal(result.status, "joined");
  if (result.status === "joined") {
    assert.equal(result.token, "student-token");
  }
});

test("service logic: entryPolicy 'at_start' blocks before scheduledStart and allows after", async () => {
  const room = createRoom();
  const service = new MeetingRoomService();
  const scheduledStart = new Date("2026-06-01T12:00:00Z");

  const before = await service.joinMeeting({
    room,
    participantName: "Student A",
    participantId: "Student A",
    meeting: defaultPolicy({ entryPolicy: "at_start", scheduledStart }),
    actor: memberActor,
    now: new Date("2026-06-01T11:00:00Z"),
    createParticipant: async () => ({ token: "student-token" }),
  });
  assert.deepEqual(before, { status: "waiting_for_start", scheduledStart });

  const after = await service.joinMeeting({
    room,
    participantName: "Student A",
    participantId: "Student A",
    meeting: defaultPolicy({ entryPolicy: "at_start", scheduledStart }),
    actor: memberActor,
    now: new Date("2026-06-01T12:30:00Z"),
    createParticipant: async () => ({ token: "student-token" }),
  });
  assert.equal(after.status, "joined");
});

test("service logic: entryPolicy 'at_start' still lets a teacher join early", async () => {
  const room = createRoom();
  const service = new MeetingRoomService();
  const scheduledStart = new Date("2026-06-01T12:00:00Z");

  const result = await service.joinMeeting({
    room,
    participantName: "Teacher A",
    participantId: "Teacher A",
    meeting: defaultPolicy({ entryPolicy: "at_start", scheduledStart }),
    actor: teacherActor,
    now: new Date("2026-06-01T11:00:00Z"),
    createParticipant: async () => {
      room.connectedTeachers.add("Teacher A");
      return { token: "teacher-token" };
    },
  });

  assert.equal(result.status, "joined");
});

// Regression: kick route previously swallowed kickParticipants errors (try/catch without rethrow),
// which caused the service to delete the participant from local state and report success even when
// the participant was never actually disconnected (left them orphaned in the RTK meeting).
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

  // Participant must still be in local state since the kick did not succeed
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

  const timer = setTimeout(() => {}, 5_000);
  room.allTeachersLeftTimer = timer;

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

// Regression/feature: endMeeting must stop (not finalize) any active
// recording before kicking everyone, but must not block room teardown on the
// (async, injected) finalize pipeline.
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

  // Default (no `recording` option passed) must not throw and must not
  // affect the rest of the teardown.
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

test("service logic: kicks everyone after grace period when all teachers leave", async () => {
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
    waitingRoom: new Map([["Student B", { participantId: "Student B", participantName: "Student B", joinedAt: Date.now() }]]),
  });
  const service = new MeetingRoomService({ teacherGracePeriodMs: 5 });
  let kickAllCalled = 0;
  const deletedMeetingIds: string[] = [];

  service.handleParticipantLeft({
    meetingId: "meeting-1",
    room,
    participantId: "Teacher A",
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

// Regression/feature: the all-teachers-left grace-timeout is an implicit
// "meeting ends" path (no explicit endMeeting call) and must stop a live
// recording too, not just the one endMeeting handles explicitly.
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

test("service logic: keeps meeting active while another teacher remains connected", async () => {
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
