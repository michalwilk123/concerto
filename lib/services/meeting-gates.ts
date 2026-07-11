/**
 * Pure meeting-gate evaluation logic.
 *
 * Standalone module: no imports from db/schema or any other project module.
 * Given a meeting's access policy plus scheduling (start + duration), an
 * actor, the current in-memory room state (host presence / teardown state),
 * and the current moment, decides whether the actor may join the meeting
 * right now, and if not, why.
 *
 * ── Lifecycle model (2026-07 calendar rework) ──────────────────────────────
 * A meeting is either:
 *   - Ad-hoc (scheduledStart === null): unchanged legacy behavior — a
 *     non-teacher waits for a host to be present (`waiting_for_host`); a
 *     teacher/admin always bypasses.
 *   - Scheduled (scheduledStart set, scheduledDurationMinutes describes the
 *     planned window `[scheduledStart, scheduledStart + duration)`):
 *       - Teachers/admins may enter from `scheduledStart - 5min` (the
 *         tech-test window) onward, with NO upper bound — they may always
 *         revive/continue the meeting after the window ends.
 *       - Members/guests may enter from `scheduledStart` onward, but only
 *         while the meeting is still "live": either still inside the
 *         scheduled window, or in overtime with a connected teacher
 *         (`hostPresent`). Once the window has passed AND no teacher is
 *         connected (and the room isn't merely mid-teardown — that's
 *         `roomEnding`, a distinct signal from "no host"), a non-teacher
 *         gets the new `meeting_ended` reason instead of `waiting_for_host`
 *         — scheduled meetings never return `waiting_for_host`.
 *       - `waiting_for_start` carries `opensAt`, the role-appropriate open
 *         time, so clients can render a correct countdown.
 */

export type AccessPolicy = "link" | "signed_in" | "assigned";

export type MeetingGateActor =
  | { kind: "guest" }
  | { kind: "user"; isGroupMember: boolean; isAssigned: boolean; isTeacher: boolean };

export interface MeetingGatePolicy {
  accessPolicy: AccessPolicy;
  requiresApproval: boolean;
  scheduledStart: Date | null;
  scheduledDurationMinutes: number | null;
}

export interface MeetingGateInput {
  meeting: MeetingGatePolicy;
  actor: MeetingGateActor;
  /** True when at least one teacher/admin is currently connected in-room. */
  hostPresent: boolean;
  /** True while the room is mid-teardown (grace period committing, etc). */
  roomEnding: boolean;
  now: Date;
}

export type GateFailureReason =
  | "access_denied"
  | "waiting_for_start"
  | "waiting_for_approval"
  | "waiting_for_host"
  | "meeting_ended";

export type GateResult =
  | { allowed: true }
  | { allowed: false; reason: "waiting_for_start"; opensAt: Date; scheduledStart: Date }
  | { allowed: false; reason: Exclude<GateFailureReason, "waiting_for_start"> };

/** Teachers/admins may join a scheduled meeting this long before its scheduledStart. */
export const TEACHER_EARLY_JOIN_MS = 5 * 60_000;

/**
 * Shared "window end" formula: `scheduledStart + (duration ?? 60min)`. The
 * single source of truth for the default-60-minutes fallback (a scheduled
 * meeting always has a duration in practice — API-enforced — but this
 * defends against a stray null turning into an instantly-infinite or
 * instantly-zero window). Exported so meeting-room-service.ts's timer/
 * reconciliation logic uses the exact same formula as this pure gate rather
 * than a second hand-copied one that could silently drift.
 */
export function scheduledWindowEnd(
  scheduledStart: Date,
  scheduledDurationMinutes: number | null,
): Date {
  return new Date(scheduledStart.getTime() + (scheduledDurationMinutes ?? 60) * 60_000);
}

/**
 * Evaluates, in order, whether an actor may join a meeting right now:
 *   1. Access policy ('link' | 'signed_in' | 'assigned')
 *   2. Scheduled timing (only when scheduledStart is set)
 *   3. Approval requirement
 *   4. Host presence (ad-hoc meetings only)
 *
 * First failing gate wins. Teachers/admins bypass gate 1 and gate 4 (ad-hoc
 * host-presence), but NOT gate 2 (scheduled timing) — they still need to
 * wait for the 5-minute early-join window, just like the plan specifies.
 */
export function evaluateMeetingGates(input: MeetingGateInput): GateResult {
  const { meeting, actor, hostPresent, roomEnding, now } = input;
  const isTeacher = actor.kind === "user" && actor.isTeacher;

  // Gate 1: access policy. Teachers/admins bypass this entirely.
  if (!isTeacher) {
    if (meeting.accessPolicy === "signed_in") {
      if (actor.kind !== "user" || !actor.isGroupMember) {
        return { allowed: false, reason: "access_denied" };
      }
    } else if (meeting.accessPolicy === "assigned") {
      if (actor.kind !== "user" || !actor.isAssigned) {
        return { allowed: false, reason: "access_denied" };
      }
    }
    // 'link' -> everyone (including guests) passes gate 1.
  }

  // Gate 2: scheduled timing (only meaningful when scheduledStart is set).
  if (meeting.scheduledStart !== null) {
    const scheduledStart = meeting.scheduledStart;
    const windowEnd = scheduledWindowEnd(scheduledStart, meeting.scheduledDurationMinutes);

    if (isTeacher) {
      const opensAt = new Date(scheduledStart.getTime() - TEACHER_EARLY_JOIN_MS);
      if (now.getTime() < opensAt.getTime()) {
        return { allowed: false, reason: "waiting_for_start", opensAt, scheduledStart };
      }
      // Teachers/admins may always enter after the early-join time, even
      // during/after overtime — they may revive an ended meeting.
    } else {
      if (now.getTime() < scheduledStart.getTime()) {
        return {
          allowed: false,
          reason: "waiting_for_start",
          opensAt: scheduledStart,
          scheduledStart,
        };
      }
      if (now.getTime() >= windowEnd.getTime()) {
        // Window has passed: still allowed while a teacher is connected and
        // the room isn't mid-teardown (overtime continuation). Otherwise the
        // meeting is considered over for non-teachers.
        if (!hostPresent || roomEnding) {
          return { allowed: false, reason: "meeting_ended" };
        }
      }
    }
  }

  // Gate 3: approval (non-teachers only; applies within the window and
  // during overtime alike).
  if (!isTeacher && meeting.requiresApproval) {
    return { allowed: false, reason: "waiting_for_approval" };
  }

  // Gate 4: host presence — ad-hoc meetings ONLY (no scheduledStart).
  // Scheduled meetings never return waiting_for_host (gate 2 already
  // handles their "nobody's here" cases via waiting_for_start/meeting_ended).
  if (!isTeacher && meeting.scheduledStart === null && !hostPresent) {
    return { allowed: false, reason: "waiting_for_host" };
  }

  return { allowed: true };
}
