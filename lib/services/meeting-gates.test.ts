import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  type AccessPolicy,
  type EntryPolicy,
  evaluateMeetingGates,
  type GateFailureReason,
  type GateResult,
  type MeetingGateActor,
  type MeetingGateInput,
} from "./meeting-gates";

const NOW = new Date("2026-07-09T12:00:00.000Z");
const PAST = new Date("2026-07-09T10:00:00.000Z"); // before NOW
const FUTURE = new Date("2026-07-09T14:00:00.000Z"); // after NOW

// --- Actor fixtures -------------------------------------------------------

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
const teacher: MeetingGateActor = {
  kind: "user",
  isGroupMember: false,
  isAssigned: false,
  isTeacher: true,
};

const actors: Record<string, MeetingGateActor> = {
  guest,
  nonMemberUser,
  member,
  assignedMember,
  assignedNonMember,
  teacher,
};

// --- Independent oracle (re-derives expected result from the spec's gate
// order, written separately from the implementation, for combinatorial
// cross-checking) --------------------------------------------------------

function oracle(input: MeetingGateInput): GateResult {
  const { meeting, actor, hostPresent, now } = input;
  const isTeacher = actor.kind === "user" && actor.isTeacher;

  if (isTeacher) {
    return { allowed: true };
  }

  // Gate 1: access policy
  if (meeting.accessPolicy === "link") {
    // everyone passes
  } else if (meeting.accessPolicy === "signed_in") {
    if (actor.kind !== "user" || !actor.isGroupMember) {
      return { allowed: false, reason: "access_denied" };
    }
  } else {
    // 'assigned'
    if (actor.kind !== "user" || !actor.isAssigned) {
      return { allowed: false, reason: "access_denied" };
    }
  }

  // Gate 2: scheduled start
  if (
    meeting.entryPolicy === "at_start" &&
    meeting.scheduledStart !== null &&
    now.getTime() < meeting.scheduledStart.getTime()
  ) {
    return { allowed: false, reason: "waiting_for_start" };
  }

  // Gate 3: approval
  if (meeting.requiresApproval) {
    return { allowed: false, reason: "waiting_for_approval" };
  }

  // Gate 4: host presence
  if (meeting.entryPolicy === "after_host" && !hostPresent) {
    return { allowed: false, reason: "waiting_for_host" };
  }

  return { allowed: true };
}

function describeActor(actor: MeetingGateActor): string {
  if (actor.kind === "guest") return "guest";
  return `user(member=${actor.isGroupMember},assigned=${actor.isAssigned},teacher=${actor.isTeacher})`;
}

function describeSchedule(scheduledStart: Date | null): string {
  if (scheduledStart === null) return "null";
  return scheduledStart === PAST ? "past" : "future";
}

// --- Full combinatorial matrix -------------------------------------------

const accessPolicies: AccessPolicy[] = ["link", "signed_in", "assigned"];
const entryPolicies: EntryPolicy[] = ["after_host", "at_start", "anytime"];
const approvalOptions = [false, true];
const hostPresentOptions = [false, true];
const scheduleOptions: (Date | null)[] = [null, PAST, FUTURE];

let matrixCaseCount = 0;

for (const accessPolicy of accessPolicies) {
  for (const entryPolicy of entryPolicies) {
    for (const requiresApproval of approvalOptions) {
      for (const [actorName, actor] of Object.entries(actors)) {
        for (const hostPresent of hostPresentOptions) {
          for (const scheduledStart of scheduleOptions) {
            matrixCaseCount += 1;
            const input: MeetingGateInput = {
              meeting: { accessPolicy, entryPolicy, requiresApproval, scheduledStart },
              actor,
              hostPresent,
              now: NOW,
            };
            const name = `matrix: access=${accessPolicy} entry=${entryPolicy} approval=${requiresApproval} actor=${actorName} host=${hostPresent} schedule=${describeSchedule(scheduledStart)}`;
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
  // 3 accessPolicy x 3 entryPolicy x 2 approval x 6 actors x 2 hostPresent x 3 schedule
  assert.equal(matrixCaseCount, 3 * 3 * 2 * 6 * 2 * 3);
});

// --- Explicit named tests for the ordering examples in the brief ---------

test("access gate: 'link' policy lets a guest through", () => {
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "link",
      entryPolicy: "anytime",
      requiresApproval: false,
      scheduledStart: null,
    },
    actor: guest,
    hostPresent: false,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: true });
});

test("access gate: 'signed_in' policy denies a guest", () => {
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "signed_in",
      entryPolicy: "anytime",
      requiresApproval: false,
      scheduledStart: null,
    },
    actor: guest,
    hostPresent: true,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: false, reason: "access_denied" });
});

test("access gate: 'signed_in' policy denies a non-member user", () => {
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "signed_in",
      entryPolicy: "anytime",
      requiresApproval: false,
      scheduledStart: null,
    },
    actor: nonMemberUser,
    hostPresent: true,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: false, reason: "access_denied" });
});

test("access gate: 'assigned' policy denies a group member who is not assigned", () => {
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "assigned",
      entryPolicy: "at_start",
      requiresApproval: true,
      scheduledStart: FUTURE,
    },
    actor: member,
    hostPresent: true,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: false, reason: "access_denied" });
});

test("access gate: 'assigned' policy passes a non-member who is individually assigned", () => {
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "assigned",
      entryPolicy: "anytime",
      requiresApproval: false,
      scheduledStart: null,
    },
    actor: assignedNonMember,
    hostPresent: true,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: true });
});

test("ordering: assigned + at_start + approval — assigned member before scheduledStart waits for start (not approval)", () => {
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "assigned",
      entryPolicy: "at_start",
      requiresApproval: true,
      scheduledStart: FUTURE,
    },
    actor: assignedMember,
    hostPresent: true,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: false, reason: "waiting_for_start" });
});

test("ordering: assigned + at_start + approval — assigned member after scheduledStart waits for approval", () => {
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "assigned",
      entryPolicy: "at_start",
      requiresApproval: true,
      scheduledStart: PAST,
    },
    actor: assignedMember,
    hostPresent: true,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: false, reason: "waiting_for_approval" });
});

test("ordering: after_host + approval off — waits for host when host absent", () => {
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "signed_in",
      entryPolicy: "after_host",
      requiresApproval: false,
      scheduledStart: null,
    },
    actor: member,
    hostPresent: false,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: false, reason: "waiting_for_host" });
});

test("ordering: after_host + approval on — waits for approval even though host is also absent (approval gate comes first)", () => {
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "signed_in",
      entryPolicy: "after_host",
      requiresApproval: true,
      scheduledStart: null,
    },
    actor: member,
    hostPresent: false,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: false, reason: "waiting_for_approval" });
});

test("teacher bypass: passes even when access policy would deny, schedule is in the future, approval is required, and host is absent", () => {
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "assigned",
      entryPolicy: "at_start",
      requiresApproval: true,
      scheduledStart: FUTURE,
    },
    actor: teacher, // not group member, not individually assigned
    hostPresent: false,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: true });
});

test("scheduledStart null never blocks entry, even with entryPolicy 'at_start'", () => {
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "link",
      entryPolicy: "at_start",
      requiresApproval: false,
      scheduledStart: null,
    },
    actor: guest,
    hostPresent: true,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: true });
});

test("a past scheduledStart never blocks entry with entryPolicy 'at_start'", () => {
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "link",
      entryPolicy: "at_start",
      requiresApproval: false,
      scheduledStart: PAST,
    },
    actor: guest,
    hostPresent: true,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: true });
});

test("entryPolicy 'anytime' skips both the time gate and the host-presence gate", () => {
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "link",
      entryPolicy: "anytime",
      requiresApproval: false,
      scheduledStart: FUTURE,
    },
    actor: guest,
    hostPresent: false,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: true });
});

test("entryPolicy 'after_host' has no time gate: future scheduledStart does not block, only host presence matters", () => {
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "link",
      entryPolicy: "after_host",
      requiresApproval: false,
      scheduledStart: FUTURE,
    },
    actor: guest,
    hostPresent: true,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: true });
});

test("fully open meeting: link + anytime + no approval + guest + no host present => allowed", () => {
  const result = evaluateMeetingGates({
    meeting: {
      accessPolicy: "link",
      entryPolicy: "anytime",
      requiresApproval: false,
      scheduledStart: null,
    },
    actor: guest,
    hostPresent: false,
    now: NOW,
  });
  assert.deepEqual(result, { allowed: true });
});

test("reason type is exhaustive: only the four documented literals are ever produced", () => {
  const validReasons: GateFailureReason[] = [
    "access_denied",
    "waiting_for_start",
    "waiting_for_approval",
    "waiting_for_host",
  ];
  for (const accessPolicy of accessPolicies) {
    for (const entryPolicy of entryPolicies) {
      for (const requiresApproval of approvalOptions) {
        for (const actor of Object.values(actors)) {
          for (const hostPresent of hostPresentOptions) {
            for (const scheduledStart of scheduleOptions) {
              const result = evaluateMeetingGates({
                meeting: { accessPolicy, entryPolicy, requiresApproval, scheduledStart },
                actor,
                hostPresent,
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
