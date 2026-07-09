/**
 * Pure meeting-gate evaluation logic.
 *
 * Standalone module: no imports from db/schema or any other project module.
 * Given a meeting's access/entry policy plus an actor and the current moment,
 * decides whether the actor may join the meeting right now, and if not, why.
 */

export type AccessPolicy = "link" | "signed_in" | "assigned";
export type EntryPolicy = "after_host" | "at_start" | "anytime";

export type MeetingGateActor =
  | { kind: "guest" }
  | { kind: "user"; isGroupMember: boolean; isAssigned: boolean; isTeacher: boolean };

export interface MeetingGateInput {
  meeting: {
    accessPolicy: AccessPolicy;
    entryPolicy: EntryPolicy;
    requiresApproval: boolean;
    scheduledStart: Date | null;
  };
  actor: MeetingGateActor;
  hostPresent: boolean;
  now: Date;
}

export type GateFailureReason =
  | "access_denied"
  | "waiting_for_start"
  | "waiting_for_approval"
  | "waiting_for_host";

export type GateResult = { allowed: true } | { allowed: false; reason: GateFailureReason };

/**
 * Evaluates, in order, whether an actor may join a meeting right now:
 *   1. Access policy ('link' | 'signed_in' | 'assigned')
 *   2. Scheduled start (only for entryPolicy 'at_start')
 *   3. Approval requirement
 *   4. Host presence (only for entryPolicy 'after_host')
 *
 * First failing gate wins. Teachers (actor.kind === 'user' && actor.isTeacher —
 * this should already encode "global admin OR group teacher" at the call site)
 * always pass gate 1 and bypass gates 2-4 entirely.
 */
export function evaluateMeetingGates(input: MeetingGateInput): GateResult {
  const { meeting, actor, hostPresent, now } = input;
  const isTeacher = actor.kind === "user" && actor.isTeacher;

  if (isTeacher) {
    return { allowed: true };
  }

  // Gate 1: access policy
  if (meeting.accessPolicy === "signed_in") {
    if (actor.kind !== "user" || !actor.isGroupMember) {
      return { allowed: false, reason: "access_denied" };
    }
  } else if (meeting.accessPolicy === "assigned") {
    // isTeacher already handled above via the early return; here we only need isAssigned.
    if (actor.kind !== "user" || !actor.isAssigned) {
      return { allowed: false, reason: "access_denied" };
    }
  }
  // 'link' -> everyone (including guests) passes gate 1.

  // Gate 2: scheduled start (entryPolicy 'at_start' only; a null or past scheduledStart never blocks)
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

  // Gate 4: host presence (entryPolicy 'after_host' only)
  if (meeting.entryPolicy === "after_host" && !hostPresent) {
    return { allowed: false, reason: "waiting_for_host" };
  }

  return { allowed: true };
}
