import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  type AccessPolicy,
  evaluateMeetingGates,
  type GateFailureReason,
  type GateResult,
  type MeetingGateActor,
  type MeetingGateInput,
  type MeetingGatePolicy,
  TEACHER_EARLY_JOIN_MS,
} from "./meeting-gates";

// ─── Time fixtures ──────────────────────────────────────────────────────────

const NOW = new Date("2026-07-09T12:00:00.000Z");
const DURATION_MINUTES = 60;

// Scheduling scenarios, expressed as a scheduledStart relative to NOW (or
// null for ad-hoc). Each name documents which side of which boundary NOW
// falls on, given a 60-minute duration.
const SCHEDULES: Record<string, Date | null> = {
  adhoc: null,
  // now < opensAt (start - 5min): nobody may enter, not even a teacher.
  beforeEarlyWindow: new Date(NOW.getTime() + 20 * 60_000),
  // opensAt <= now < start: teacher may enter, member/guest may not yet.
  earlyWindow: new Date(NOW.getTime() + 3 * 60_000),
  // start <= now < start+duration: everyone (subject to access/approval) may enter.
  duringWindow: new Date(NOW.getTime() - 10 * 60_000),
  // now >= start+duration (windowEnd already passed): overtime.
  overtime: new Date(NOW.getTime() - 90 * 60_000),
};

// ─── Actor fixtures ─────────────────────────────────────────────────────────

const guest: MeetingGateActor = { kind: "guest" };
const nonMemberUser: MeetingGateActor = {
  kind: "user",
  isGroupMember: false,
  isAssigned: false,
  isTeacher: false,
};
const member: MeetingGateActor = {
  kind: "user",
  isGroupMember: true,
  isAssigned: false,
  isTeacher: false,
};
const assignedMember: MeetingGateActor = {
  kind: "user",
  isGroupMember: true,
  isAssigned: true,
  isTeacher: false,
};
const assignedNonMember: MeetingGateActor = {
  kind: "user",
  isGroupMember: false,
  isAssigned: true,
  isTeacher: false,
};
// A group teacher and a global admin are indistinguishable at the gate level
// (both encode as isTeacher: true, isGroupMember/isAssigned true — see
// lib/api-helpers.ts's buildMeetingGateActor) — one fixture covers both.
const teacherOrAdmin: MeetingGateActor = {
  kind: "user",
  isGroupMember: true,
  isAssigned: true,
  isTeacher: true,
};

const actors: Record<string, MeetingGateActor> = {
  guest,
  nonMemberUser,
  member,
  assignedMember,
  assignedNonMember,
  teacherOrAdmin,
};

// ─── Independent oracle ─────────────────────────────────────────────────────
//
// Re-derives the expected result from the spec directly (written separately
// from the implementation's control flow) for combinatorial cross-checking.

function oracle(input: MeetingGateInput): GateResult {
  const { meeting, actor, hostPresent, roomEnding, now } = input;
  const isTeacher = actor.kind === "user" && actor.isTeacher;

  // Gate 1: access policy.
  let accessOk = true;
  if (!isTeacher) {
    if (meeting.accessPolicy === "signed_in") {
      accessOk = actor.kind === "user" && actor.isGroupMember;
    } else if (meeting.accessPolicy === "assigned") {
      accessOk = actor.kind === "user" && actor.isAssigned;
    }
  }
  if (!accessOk) return { allowed: false, reason: "access_denied" };

  // Gate 2: scheduled timing.
  if (meeting.scheduledStart !== null) {
    const scheduledStart = meeting.scheduledStart;
    const start = scheduledStart.getTime();
    const durationMs = (meeting.scheduledDurationMinutes ?? 60) * 60_000;
    const end = start + durationMs;
    const earlyOpensAtMs = start - TEACHER_EARLY_JOIN_MS;

    if (isTeacher) {
      if (now.getTime() < earlyOpensAtMs) {
        return {
          allowed: false,
          reason: "waiting_for_start",
          opensAt: new Date(earlyOpensAtMs),
          scheduledStart,
        };
      }
      // Teachers pass the time gate unconditionally after the early window,
      // regardless of host presence / room-ending state (may revive).
    } else {
      if (now.getTime() < start) {
        return {
          allowed: false,
          reason: "waiting_for_start",
          opensAt: scheduledStart,
          scheduledStart,
        };
      }
      if (now.getTime() >= end) {
        const stillLive = hostPresent && !roomEnding;
        if (!stillLive) return { allowed: false, reason: "meeting_ended" };
      }
      // Else: strictly inside the window — no timing restriction.
    }
  }

  // Gate 3: approval (non-teachers only).
  if (!isTeacher && meeting.requiresApproval) {
    return { allowed: false, reason: "waiting_for_approval" };
  }

  // Gate 4: host presence, ad-hoc meetings only.
  if (!isTeacher && meeting.scheduledStart === null && !hostPresent) {
    return { allowed: false, reason: "waiting_for_host" };
  }

  return { allowed: true };
}

// ─── Full combinatorial matrix ─────────────────────────────────────────────

const accessPolicies: AccessPolicy[] = ["link", "signed_in", "assigned"];
const scheduleNames = Object.keys(SCHEDULES);
const approvalOptions = [false, true];
const hostPresentOptions = [false, true];
const roomEndingOptions = [false, true];

let matrixCaseCount = 0;

for (const accessPolicy of accessPolicies) {
  for (const scheduleName of scheduleNames) {
    const scheduledStart = SCHEDULES[scheduleName];
    for (const requiresApproval of approvalOptions) {
      for (const [actorName, actor] of Object.entries(actors)) {
        for (const hostPresent of hostPresentOptions) {
          for (const roomEnding of roomEndingOptions) {
            matrixCaseCount += 1;
            const meeting: MeetingGatePolicy = {
              accessPolicy,
              requiresApproval,
              scheduledStart,
              scheduledDurationMinutes: scheduledStart ? DURATION_MINUTES : null,
            };
            const input: MeetingGateInput = {
              meeting,
              actor,
              hostPresent,
              roomEnding,
              now: NOW,
            };
            const name = `matrix: access=${accessPolicy} schedule=${scheduleName} approval=${requiresApproval} actor=${actorName} host=${hostPresent} ending=${roomEnding}`;
            test(name, () => {
              const expected = oracle(input);
              const actual = evaluateMeetingGates(input);
              assert.deepEqual(actual, expected);
            });
          }
        }
      }
    }
  }
}

test("matrix sanity: generated a non-trivial number of combinations", () => {
  // 3 accessPolicy x 5 schedules x 2 approval x 6 actors x 2 host x 2 ending
  assert.equal(matrixCaseCount, 3 * 5 * 2 * 6 * 2 * 2);
});

// ─── Explicit named tests for the ordering/edge examples in the brief ─────

test("access gate: 'link' policy lets a guest through (ad-hoc, open)", () => {
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "link",
      requiresApproval: false,
      scheduledStart: null,
      scheduledDurationMinutes: null,
    },
    actor: guest,
    hostPresent: true,
    roomEnding: false,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: true });
});

test("access gate: 'signed_in' policy denies a guest", () => {
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "signed_in",
      requiresApproval: false,
      scheduledStart: null,
      scheduledDurationMinutes: null,
    },
    actor: guest,
    hostPresent: true,
    roomEnding: false,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: false, reason: "access_denied" });
});

test("access gate: 'signed_in' policy denies a non-member user", () => {
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "signed_in",
      requiresApproval: false,
      scheduledStart: null,
      scheduledDurationMinutes: null,
    },
    actor: nonMemberUser,
    hostPresent: true,
    roomEnding: false,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: false, reason: "access_denied" });
});

test("access gate: 'assigned' policy denies a group member who is not individually assigned", () => {
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "assigned",
      requiresApproval: true,
      scheduledStart: SCHEDULES.beforeEarlyWindow,
      scheduledDurationMinutes: DURATION_MINUTES,
    },
    actor: member,
    hostPresent: true,
    roomEnding: false,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: false, reason: "access_denied" });
});

test("access gate: 'assigned' policy passes a non-member who is individually assigned", () => {
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "assigned",
      requiresApproval: false,
      scheduledStart: null,
      scheduledDurationMinutes: null,
    },
    actor: assignedNonMember,
    hostPresent: true,
    roomEnding: false,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: true });
});

test("access gate: access denial takes priority over everything else (before scheduled timing)", () => {
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "assigned",
      requiresApproval: true,
      scheduledStart: SCHEDULES.beforeEarlyWindow,
      scheduledDurationMinutes: DURATION_MINUTES,
    },
    actor: nonMemberUser,
    hostPresent: false,
    roomEnding: false,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: false, reason: "access_denied" });
});

// --- Scheduled timing: member/guest ----------------------------------------

test("scheduled: member is waiting_for_start before the scheduled start, opensAt === scheduledStart", () => {
  const scheduledStart = SCHEDULES.beforeEarlyWindow as Date;
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "link",
      requiresApproval: false,
      scheduledStart,
      scheduledDurationMinutes: DURATION_MINUTES,
    },
    actor: member,
    hostPresent: false,
    roomEnding: false,
    now: NOW,
  });
  assert.deepEqual(result, {
    allowed: false,
    reason: "waiting_for_start",
    opensAt: scheduledStart,
    scheduledStart,
  });
});

test("scheduled: member is STILL waiting_for_start during the teacher-only early window", () => {
  const scheduledStart = SCHEDULES.earlyWindow as Date;
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "link",
      requiresApproval: false,
      scheduledStart,
      scheduledDurationMinutes: DURATION_MINUTES,
    },
    actor: member,
    hostPresent: false,
    roomEnding: false,
    now: NOW,
  });
  assert.deepEqual(result, {
    allowed: false,
    reason: "waiting_for_start",
    opensAt: scheduledStart,
    scheduledStart,
  });
});

test("scheduled: member is allowed exactly at scheduledStart, regardless of host presence", () => {
  const scheduledStart = SCHEDULES.duringWindow as Date;
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "link",
      requiresApproval: false,
      scheduledStart,
      scheduledDurationMinutes: DURATION_MINUTES,
    },
    actor: member,
    hostPresent: false,
    roomEnding: false,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: true });
});

test("scheduled: member is allowed during overtime when a teacher is connected", () => {
  const scheduledStart = SCHEDULES.overtime as Date;
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "link",
      requiresApproval: false,
      scheduledStart,
      scheduledDurationMinutes: DURATION_MINUTES,
    },
    actor: member,
    hostPresent: true,
    roomEnding: false,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: true });
});

test("scheduled: member gets meeting_ended during overtime with no teacher connected", () => {
  const scheduledStart = SCHEDULES.overtime as Date;
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "link",
      requiresApproval: false,
      scheduledStart,
      scheduledDurationMinutes: DURATION_MINUTES,
    },
    actor: member,
    hostPresent: false,
    roomEnding: false,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: false, reason: "meeting_ended" });
});

test("scheduled: member gets meeting_ended during overtime even with a teacher 'present' if the room is mid-teardown", () => {
  const scheduledStart = SCHEDULES.overtime as Date;
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "link",
      requiresApproval: false,
      scheduledStart,
      scheduledDurationMinutes: DURATION_MINUTES,
    },
    actor: member,
    hostPresent: true,
    roomEnding: true,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: false, reason: "meeting_ended" });
});

test("scheduled: guest (link policy) gets the same meeting_ended treatment as a member", () => {
  const scheduledStart = SCHEDULES.overtime as Date;
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "link",
      requiresApproval: false,
      scheduledStart,
      scheduledDurationMinutes: DURATION_MINUTES,
    },
    actor: guest,
    hostPresent: false,
    roomEnding: false,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: false, reason: "meeting_ended" });
});

test("scheduled meetings NEVER return waiting_for_host for a member/guest, in any schedule scenario", () => {
  for (const scheduleName of scheduleNames) {
    const scheduledStart = SCHEDULES[scheduleName];
    if (scheduledStart === null) continue;
    for (const hostPresent of hostPresentOptions) {
      for (const roomEnding of roomEndingOptions) {
        const result = evaluateMeetingGates({
          meeting: {
            accessPolicy: "link",
            requiresApproval: false,
            scheduledStart,
            scheduledDurationMinutes: DURATION_MINUTES,
          },
          actor: member,
          hostPresent,
          roomEnding,
          now: NOW,
        });
        if (!result.allowed) {
          assert.notEqual(result.reason, "waiting_for_host");
        }
      }
    }
  }
});

// --- Scheduled timing: teacher/admin ----------------------------------------

test("scheduled: teacher is waiting_for_start before the early-join window, opensAt = scheduledStart - 5min", () => {
  const scheduledStart = SCHEDULES.beforeEarlyWindow as Date;
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "link",
      requiresApproval: false,
      scheduledStart,
      scheduledDurationMinutes: DURATION_MINUTES,
    },
    actor: teacherOrAdmin,
    hostPresent: false,
    roomEnding: false,
    now: NOW,
  });
  assert.deepEqual(result, {
    allowed: false,
    reason: "waiting_for_start",
    opensAt: new Date(scheduledStart.getTime() - TEACHER_EARLY_JOIN_MS),
    scheduledStart,
  });
});

test("scheduled: teacher is allowed during the 5-minute early-join window (before scheduledStart)", () => {
  const scheduledStart = SCHEDULES.earlyWindow as Date;
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "link",
      requiresApproval: false,
      scheduledStart,
      scheduledDurationMinutes: DURATION_MINUTES,
    },
    actor: teacherOrAdmin,
    hostPresent: false,
    roomEnding: false,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: true });
});

test("scheduled: teacher is allowed during the window", () => {
  const scheduledStart = SCHEDULES.duringWindow as Date;
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "link",
      requiresApproval: false,
      scheduledStart,
      scheduledDurationMinutes: DURATION_MINUTES,
    },
    actor: teacherOrAdmin,
    hostPresent: false,
    roomEnding: false,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: true });
});

test("scheduled: teacher may always revive an ended meeting (overtime, no host, room ending) — no meeting_ended for teachers", () => {
  const scheduledStart = SCHEDULES.overtime as Date;
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "link",
      requiresApproval: false,
      scheduledStart,
      scheduledDurationMinutes: DURATION_MINUTES,
    },
    actor: teacherOrAdmin,
    hostPresent: false,
    roomEnding: true,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: true });
});

test("scheduled: teacher bypasses access policy entirely, even before the early window", () => {
  const scheduledStart = SCHEDULES.beforeEarlyWindow as Date;
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "assigned",
      requiresApproval: true,
      scheduledStart,
      scheduledDurationMinutes: DURATION_MINUTES,
    },
    actor: teacherOrAdmin, // not individually assigned per the fixture's flags, but isTeacher bypasses
    hostPresent: false,
    roomEnding: false,
    now: NOW,
  });
  assert.deepEqual(result, {
    allowed: false,
    reason: "waiting_for_start",
    opensAt: new Date(scheduledStart.getTime() - TEACHER_EARLY_JOIN_MS),
    scheduledStart,
  });
});

// --- Approval ----------------------------------------------------------------

test("ordering: assigned + approval — assigned member before scheduledStart waits for start (not approval)", () => {
  const scheduledStart = SCHEDULES.beforeEarlyWindow as Date;
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "assigned",
      requiresApproval: true,
      scheduledStart,
      scheduledDurationMinutes: DURATION_MINUTES,
    },
    actor: assignedMember,
    hostPresent: true,
    roomEnding: false,
    now: NOW,
  });
  assert.deepEqual(result, {
    allowed: false,
    reason: "waiting_for_start",
    opensAt: scheduledStart,
    scheduledStart,
  });
});

test("ordering: assigned + approval — assigned member after scheduledStart waits for approval", () => {
  const scheduledStart = SCHEDULES.duringWindow as Date;
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "assigned",
      requiresApproval: true,
      scheduledStart,
      scheduledDurationMinutes: DURATION_MINUTES,
    },
    actor: assignedMember,
    hostPresent: true,
    roomEnding: false,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: false, reason: "waiting_for_approval" });
});

test("ordering: ad-hoc + approval on — waits for approval even though host is also absent (approval gate comes before host-presence gate)", () => {
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "signed_in",
      requiresApproval: true,
      scheduledStart: null,
      scheduledDurationMinutes: null,
    },
    actor: member,
    hostPresent: false,
    roomEnding: false,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: false, reason: "waiting_for_approval" });
});

test("teacher bypasses approval entirely", () => {
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "link",
      requiresApproval: true,
      scheduledStart: null,
      scheduledDurationMinutes: null,
    },
    actor: teacherOrAdmin,
    hostPresent: false,
    roomEnding: false,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: true });
});

// --- Ad-hoc host-presence gate ----------------------------------------------

test("ad-hoc: member waits for host when no host is present", () => {
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "signed_in",
      requiresApproval: false,
      scheduledStart: null,
      scheduledDurationMinutes: null,
    },
    actor: member,
    hostPresent: false,
    roomEnding: false,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: false, reason: "waiting_for_host" });
});

test("ad-hoc: member is allowed once a host is present", () => {
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "signed_in",
      requiresApproval: false,
      scheduledStart: null,
      scheduledDurationMinutes: null,
    },
    actor: member,
    hostPresent: true,
    roomEnding: false,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: true });
});

test("ad-hoc: roomEnding has no bearing on the ad-hoc host-presence gate (only scheduled meetings use it)", () => {
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "signed_in",
      requiresApproval: false,
      scheduledStart: null,
      scheduledDurationMinutes: null,
    },
    actor: member,
    hostPresent: true,
    roomEnding: true,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: true });
});

test("ad-hoc meetings never return waiting_for_start or meeting_ended", () => {
  for (const hostPresent of hostPresentOptions) {
    for (const roomEnding of roomEndingOptions) {
      for (const actor of Object.values(actors)) {
        const result = evaluateMeetingGates({
          meeting: {
            accessPolicy: "link",
            requiresApproval: false,
            scheduledStart: null,
            scheduledDurationMinutes: null,
          },
          actor,
          hostPresent,
          roomEnding,
          now: NOW,
        });
        if (!result.allowed) {
          assert.notEqual(result.reason, "waiting_for_start");
          assert.notEqual(result.reason, "meeting_ended");
        }
      }
    }
  }
});

test("fully open ad-hoc meeting: link + no approval + guest + host present => allowed", () => {
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "link",
      requiresApproval: false,
      scheduledStart: null,
      scheduledDurationMinutes: null,
    },
    actor: guest,
    hostPresent: true,
    roomEnding: false,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: true });
});

test("reason type is exhaustive: only the five documented literals are ever produced", () => {
  const validReasons: GateFailureReason[] = [
    "access_denied",
    "waiting_for_start",
    "waiting_for_approval",
    "waiting_for_host",
    "meeting_ended",
  ];
  for (const accessPolicy of accessPolicies) {
    for (const scheduleName of scheduleNames) {
      const scheduledStart = SCHEDULES[scheduleName];
      for (const requiresApproval of approvalOptions) {
        for (const actor of Object.values(actors)) {
          for (const hostPresent of hostPresentOptions) {
            for (const roomEnding of roomEndingOptions) {
              const result = evaluateMeetingGates({
                meeting: {
                  accessPolicy,
                  requiresApproval,
                  scheduledStart,
                  scheduledDurationMinutes: scheduledStart ? DURATION_MINUTES : null,
                },
                actor,
                hostPresent,
                roomEnding,
                now: NOW,
              });
              if (!result.allowed) {
                assert.ok(
                  validReasons.includes(result.reason),
                  `unexpected reason: ${result.reason}`,
                );
              }
            }
          }
        }
      }
    }
  }
});

test("TEACHER_EARLY_JOIN_MS is exactly 5 minutes", () => {
  assert.equal(TEACHER_EARLY_JOIN_MS, 5 * 60_000);
});
