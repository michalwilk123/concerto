import * as observability from "@/lib/observability";
import type { Room } from "@/lib/room-store";
import type { Role } from "@/types/room";
import {
  type AccessPolicy,
  evaluateMeetingGates,
  type MeetingGateActor,
  scheduledWindowEnd,
} from "./meeting-gates";

type Logger = Pick<Console, "log" | "error">;

/** Same injectable-observability seam as RecordingService (recording-service.ts). */
export interface ObservabilitySink {
  captureError(params: Omit<observability.CaptureErrorParams, "source">): Promise<number | null>;
}

const defaultObservability: ObservabilitySink = {
  captureError: (params) =>
    observability.captureError({ source: "meeting-room-service", ...params }),
};

/**
 * The subset of RecordingService's public surface `endMeeting` needs.
 * Injected via the constructor (same precedent as `logger`) rather than
 * per-call like `kickAllParticipants`/`deleteMeetingRoom`, since it's a
 * self-contained, meetingId-scoped collaborator with no per-call closures.
 * Defaults to a no-op so existing call sites (and this file's tests) are
 * unaffected unless they opt in — see `lib/services/meeting-room.ts` for the
 * production wiring to the real `recordingService` singleton.
 */
export interface RecordingLifecycle {
  getActiveRecording(meetingId: string): Promise<{ id: string } | null>;
  stopRecording(params: { audioId: string }): Promise<unknown>;
}

const noopRecordingLifecycle: RecordingLifecycle = {
  getActiveRecording: async () => null,
  stopRecording: async () => undefined,
};

/** The subset of a meeting's row needed to evaluate its join gates. */
export interface JoinMeetingPolicy {
  accessPolicy: AccessPolicy;
  requiresApproval: boolean;
  scheduledStart: Date | null;
  scheduledDurationMinutes: number | null;
}

export type JoinMeetingResult =
  | { status: "joined"; token: string }
  | { status: "waiting_for_host" }
  | { status: "waiting_for_approval" }
  | { status: "waiting_for_start"; scheduledStart: Date; opensAt: Date }
  | { status: "meeting_ended" }
  | { status: "access_denied" };

export type ApproveParticipantResult =
  | { status: "approved"; token: string; role: Role }
  | { status: "not_in_waiting_room" };

export type KickParticipantResult =
  | { status: "kicked"; participantId: string }
  | { status: "no_active_session" }
  | { status: "participant_not_found" };

/** Room-mutation callbacks shared by every path that can tear a room down. */
export interface RoomTeardownOps {
  kickAllParticipants: () => Promise<void>;
  deleteMeetingRoom: (meetingId: string) => void;
}

type TeardownReason = "explicit" | "grace_expired" | "window_end" | "reconcile";

/**
 * Clears a room's window-end timer if one is armed. Safe to call
 * unconditionally (no-op when nothing is armed). Used both internally
 * (teardownMeeting) and externally by the meetings PATCH route whenever a
 * schedule change (including clearing it entirely) makes an already-armed
 * timer stale — without this, a timer armed against the old schedule would
 * still fire later and tear down what may now be an ad-hoc (or
 * differently-scheduled) meeting.
 */
export function clearWindowEndTimer(room: Pick<Room, "windowEndTimer">): void {
  if (room.windowEndTimer) {
    clearTimeout(room.windowEndTimer);
    room.windowEndTimer = undefined;
  }
}

/**
 * Shared `hostPresent` computation for the pure gate: raw connected-teacher
 * count, broadened (scheduled meetings only) to also cover a still-pending
 * grace period — see `joinMeeting`'s doc comment for the full rationale.
 * Exported so callers that pre-evaluate the gate before `joinMeeting` runs
 * (e.g. `ensureRealtimeKitMeetingForGate`) stay consistent with it, per the
 * "same immutable context" requirement.
 */
export function computeHostPresentForGate(
  meeting: Pick<JoinMeetingPolicy, "scheduledStart">,
  room: Pick<Room, "connectedTeachers" | "allTeachersLeftTimer">,
): boolean {
  return (
    room.connectedTeachers.size > 0 ||
    (meeting.scheduledStart !== null && room.allTeachersLeftTimer !== undefined)
  );
}

interface MeetingRoomServiceOptions {
  teacherGracePeriodMs?: number;
  logger?: Logger;
  recording?: RecordingLifecycle;
  observability?: ObservabilitySink;
}

export class MeetingRoomService {
  private readonly teacherGracePeriodMs: number;
  private readonly logger: Logger;
  private readonly recording: RecordingLifecycle;
  private readonly obs: ObservabilitySink;

  constructor(options: MeetingRoomServiceOptions = {}) {
    this.teacherGracePeriodMs = options.teacherGracePeriodMs ?? 15_000;
    this.logger = options.logger ?? console;
    this.recording = options.recording ?? noopRecordingLifecycle;
    this.obs = options.observability ?? defaultObservability;
  }

  /**
   * The single idempotent teardown path used by EVERY "meeting ends" flow:
   * an explicit end (teacher clicks "end meeting"), the ad-hoc/overtime
   * teacher-left grace timer, the scheduled-meeting window-end timer, and
   * join-time reconciliation for a room whose window-end timer was missed
   * (server restart, or simply never armed). All of them stop any active
   * recording, kick RTK participants, clear the waiting room + approved
   * tokens + rejected set + participants, clear BOTH timers, and delete the
   * room — never divergently.
   *
   * Guards:
   *  - `room.ending` makes this a no-op if teardown already committed/is
   *    committing for this room instance (double-run protection).
   *  - Every reason except the explicit end re-checks teacher presence right
   *    before committing — a teacher who reconnected during the grace/window
   *    countdown (or between a missed-timer detection and this call) aborts
   *    the teardown instead of kicking them out from under themselves.
   *
   * State commit (the `ending` flag, both timers, every in-memory room map,
   * and the room-registry delete) always happens synchronously, before this
   * method's first `await` — so by the time any caller observes the room
   * again (e.g. a concurrent join re-evaluating gates, or a teacher reviving
   * it), the room is already in its final "torn down" shape. Only the slow
   * *external* cleanup (stopping an active recording, kicking RTK
   * participants over HTTP) happens after that, and is the part `awaitCleanup`
   * controls — never the state commit itself.
   */
  private async teardownMeeting(params: {
    meetingId: string;
    room: Room;
    reason: TeardownReason;
    ops: RoomTeardownOps;
    /**
     * When false, the slow external-cleanup tail (below) runs in the
     * background instead of being awaited — used only by `joinMeeting`'s
     * join-time reconciliation path, so an admitted joiner isn't stalled
     * behind an RTK HTTP round-trip for a stale room nobody asked them to
     * wait on. Every other call site keeps today's fully-awaited behavior
     * (default true).
     */
    awaitCleanup?: boolean;
  }): Promise<void> {
    const { meetingId, room, reason, ops, awaitCleanup = true } = params;

    if (room.ending) return;
    if (reason !== "explicit" && room.connectedTeachers.size > 0) return;

    room.ending = true;
    if (room.allTeachersLeftTimer) {
      clearTimeout(room.allTeachersLeftTimer);
      room.allTeachersLeftTimer = undefined;
    }
    clearWindowEndTimer(room);
    room.waitingRoom.clear();
    room.approvedTokens.clear();
    room.rejectedParticipants.clear();
    room.participants.clear();
    room.connectedTeachers.clear();
    ops.deleteMeetingRoom(meetingId);

    const cleanup = this.runExternalTeardownCleanup(meetingId, room, ops);
    if (awaitCleanup) {
      await cleanup;
    } else {
      cleanup.catch((error) => {
        this.logger.error(
          `[meeting-room-service] background teardown cleanup failed for ${meetingId}:`,
          error,
        );
      });
    }
  }

  /**
   * The slow external tail of teardown: stop any active recording, then kick
   * RTK participants. Split out of `teardownMeeting` so its synchronous state
   * commit (above) can complete before this even starts, and so this half
   * alone can be deferred to the background per `awaitCleanup`.
   */
  private async runExternalTeardownCleanup(
    meetingId: string,
    room: Room,
    ops: RoomTeardownOps,
  ): Promise<void> {
    await this.stopActiveRecording(meetingId);

    try {
      if (room.rtkMeetingId) {
        await ops.kickAllParticipants();
      }
    } catch (error) {
      this.logger.error("[meeting-room-service] Failed to kick all participants:", error);
      // Teardown already committed (state cleared synchronously above) while
      // participants may remain connected to the RTK session.
      this.obs
        .captureError({
          event: "meeting.kick_all_failed",
          severity: "error",
          error,
          meetingId,
        })
        .catch(() => {});
    }
  }

  async joinMeeting(params: {
    meetingId: string;
    room: Room;
    participantName: string;
    participantId: string;
    meeting: JoinMeetingPolicy;
    actor: MeetingGateActor;
    userId?: string;
    /** Injectable clock for tests; defaults to the real current time. */
    now?: Date;
    createParticipant: () => Promise<{ token: string }>;
    /** Only invoked if join-time reconciliation must tear a stale room down. */
    kickAllParticipants: () => Promise<void>;
    deleteMeetingRoom: (meetingId: string) => void;
    /** Re-registers `room` as the canonical room for `meetingId` — a no-op
     * when it already is, but required after a reconciliation teardown that
     * a teacher's "allowed" (revival) result then needs to build on. */
    registerMeetingRoom: (meetingId: string, room: Room) => void;
  }): Promise<JoinMeetingResult> {
    const {
      meetingId,
      room,
      participantName,
      participantId,
      meeting,
      actor,
      userId,
      now,
      createParticipant,
      kickAllParticipants,
      deleteMeetingRoom,
      registerMeetingRoom,
    } = params;
    const at = now ?? new Date();

    // Timers are not authoritative (server restarts drop them, and a timer
    // can simply be missed) — reconcile on every join for a scheduled
    // meeting: if the window has passed and nobody is here to keep it going,
    // tear it down for real right now instead of leaving a stale room lying
    // around for the gate to merely frown at.
    if (meeting.scheduledStart) {
      const windowEnd = scheduledWindowEnd(
        meeting.scheduledStart,
        meeting.scheduledDurationMinutes,
      );
      const missedWindowEnd =
        at.getTime() >= windowEnd.getTime() &&
        room.connectedTeachers.size === 0 &&
        room.allTeachersLeftTimer === undefined &&
        !room.ending;
      if (missedWindowEnd) {
        // Not awaited-through: the slow tail (stop-recording, RTK kick) must
        // not stall THIS join — the state commit (ending flag, map delete)
        // already happened synchronously inside teardownMeeting by the time
        // this resolves, which is all the gate evaluation right below needs.
        await this.teardownMeeting({
          meetingId,
          room,
          reason: "reconcile",
          ops: { kickAllParticipants, deleteMeetingRoom },
          awaitCleanup: false,
        });
      }
    }

    const gate = evaluateMeetingGates({
      meeting,
      actor,
      hostPresent: computeHostPresentForGate(meeting, room),
      roomEnding: room.ending === true,
      now: at,
    });

    if (!gate.allowed) {
      if (gate.reason === "waiting_for_approval") {
        if (!room.waitingRoom.has(participantId)) {
          room.waitingRoom.set(participantId, {
            participantId,
            participantName,
            joinedAt: Date.now(),
            userId,
          });
        }
        return { status: "waiting_for_approval" };
      }
      if (gate.reason === "waiting_for_start") {
        return {
          status: "waiting_for_start",
          scheduledStart: gate.scheduledStart,
          opensAt: gate.opensAt,
        };
      }
      if (gate.reason === "waiting_for_host") {
        return { status: "waiting_for_host" };
      }
      if (gate.reason === "meeting_ended") {
        return { status: "meeting_ended" };
      }
      return { status: "access_denied" };
    }

    // Admitted (or a teacher reviving a just-torn-down scheduled meeting) —
    // reset `ending` FIRST: reconciliation above may have just torn this room
    // down (setting `ending = true`) before the teacher's gate result decided
    // to revive it. Left unset, every future join/status poll against this
    // same room object would keep computing `roomEnding: true` and see
    // `meeting_ended` forever, even though the room is very much alive again.
    // A no-op when nothing was torn down (the common case). Then make sure
    // `room` is the one registered for this meetingId before creating the
    // participant — also idempotent when nothing changed.
    room.ending = false;
    registerMeetingRoom(meetingId, room);

    const { token } = await createParticipant();
    return { status: "joined", token };
  }

  /**
   * Arms the scheduled-meeting window-end timer: fires at
   * `scheduledStart + duration`, ending the room if no teacher is connected
   * at that point (the students-only-room case — a teacher never showed, or
   * left before the window ended without triggering the teacher-left path).
   * If a teacher IS connected when it fires, it's a no-op — overtime
   * continuation is owned by `handleParticipantLeft`'s grace timer from then
   * on. Must be called whenever a room for a scheduled meeting is created OR
   * restored; idempotent (no-ops if already armed for this room instance).
   *
   * Generation-guarded via `getCurrentRoom`: if `room` is no longer the
   * canonical room for `meetingId` by the time the timer fires (deleted and
   * possibly recreated), it no-ops instead of tearing down a stranger.
   */
  armWindowEndTimer(params: {
    meetingId: string;
    room: Room;
    scheduledStart: Date;
    scheduledDurationMinutes: number | null;
    now?: Date;
    getCurrentRoom: () => Room | undefined;
    kickAllParticipants: () => Promise<void>;
    deleteMeetingRoom: (meetingId: string) => void;
  }): void {
    const {
      meetingId,
      room,
      scheduledStart,
      scheduledDurationMinutes,
      now,
      getCurrentRoom,
      kickAllParticipants,
      deleteMeetingRoom,
    } = params;

    if (room.windowEndTimer || room.ending) return;

    const windowEnd = scheduledWindowEnd(scheduledStart, scheduledDurationMinutes);
    const at = now ?? new Date();
    const delayMs = windowEnd.getTime() - at.getTime();
    // Already past window end — join-time reconciliation (or the
    // teacher-left path) handles this case; nothing to arm.
    if (delayMs <= 0) return;

    room.windowEndTimer = setTimeout(() => {
      room.windowEndTimer = undefined;
      if (getCurrentRoom() !== room) return; // generation guard
      if (room.connectedTeachers.size > 0) return; // overtime continues

      this.teardownMeeting({
        meetingId,
        room,
        reason: "window_end",
        ops: { kickAllParticipants, deleteMeetingRoom },
      }).catch((error) => {
        this.logger.error(
          `[meeting-room-service] window-end teardown failed for ${meetingId}:`,
          error,
        );
      });
    }, delayMs);
  }

  async approveWaitingParticipant(params: {
    room: Room;
    participantName: string;
    participantId: string;
    role: Role;
    createParticipant: () => Promise<{ token: string }>;
  }): Promise<ApproveParticipantResult> {
    const { room, participantName, participantId, role, createParticipant } = params;
    const waitingEntry = room.waitingRoom.get(participantId);
    if (!waitingEntry) {
      return { status: "not_in_waiting_room" };
    }

    const { token } = await createParticipant();
    room.waitingRoom.delete(participantId);
    return { status: "approved", token, role };
  }

  async kickParticipant(params: {
    room: Room;
    participantId: string;
    listParticipants: () => Promise<Array<{ id: string; name: string }>>;
    kickParticipants: (participantIds: string[]) => Promise<void>;
  }): Promise<KickParticipantResult> {
    const { room, participantId, listParticipants, kickParticipants } = params;
    if (!room.rtkMeetingId) {
      return { status: "no_active_session" };
    }

    const localEntry = [...room.participants.entries()].find(
      ([customId, participant]) =>
        customId === participantId || participant.rtkId === participantId,
    );
    let rtkParticipantId = localEntry?.[1].rtkId;
    if (!rtkParticipantId) {
      const participants = await listParticipants();
      rtkParticipantId = participants.find((participant) => participant.id === participantId)?.id;
      if (!rtkParticipantId) {
        return { status: "participant_not_found" };
      }
    }

    await kickParticipants([rtkParticipantId]);
    if (localEntry) {
      room.participants.delete(localEntry[0]);
      room.connectedTeachers.delete(localEntry[0]);
    }
    return { status: "kicked", participantId: rtkParticipantId };
  }

  async endMeeting(params: {
    meetingId: string;
    room: Room;
    kickAllParticipants: () => Promise<void>;
    deleteMeetingRoom: (meetingId: string) => void;
  }): Promise<void> {
    const { meetingId, room, kickAllParticipants, deleteMeetingRoom } = params;
    await this.teardownMeeting({
      meetingId,
      room,
      reason: "explicit",
      ops: { kickAllParticipants, deleteMeetingRoom },
    });
  }

  /**
   * Stop (not finalize) any active recording for a meeting. This is a CAS
   * UPDATE + notify only — finalize (remux/upload) continues async inside
   * RecordingService and is intentionally not awaited here so slow media
   * work never blocks room teardown.
   *
   * Shared by every "meeting ends" path via `teardownMeeting` above.
   */
  private async stopActiveRecording(meetingId: string): Promise<void> {
    try {
      const active = await this.recording.getActiveRecording(meetingId);
      if (active) {
        await this.recording.stopRecording({ audioId: active.id });
      }
    } catch (error) {
      this.logger.error(
        `[meeting-room-service] Failed to stop active recording for ${meetingId}:`,
        error,
      );
      // Critical: teardown continues successfully while capture may remain
      // running (no client will ever stop it, since the room is about to be
      // deleted).
      this.obs
        .captureError({
          event: "recording.meeting_end_stop_failed",
          severity: "fatal",
          error,
          meetingId,
        })
        .catch(() => {});
    }
  }

  handleParticipantJoined(params: { room: Room; participantId: string }): void {
    const { room, participantId } = params;
    const participant = room.participants.get(participantId);
    if (participant?.role !== "teacher") return;

    room.connectedTeachers.add(participantId);
    if (room.allTeachersLeftTimer) {
      clearTimeout(room.allTeachersLeftTimer);
      room.allTeachersLeftTimer = undefined;
    }
  }

  /**
   * Called when any participant disconnects. Only matters when it was the
   * LAST connected teacher: for an ad-hoc meeting, or a scheduled meeting
   * already past its window (overtime), that arms the grace-period teardown
   * timer exactly as before. For a scheduled meeting still WITHIN its window
   * (`now < scheduledStart + duration`), the meeting stays up — no grace
   * timer is armed; students may keep joining per the documented "teacherless
   * student room until window end" behavior (window-end timer cleans it up
   * later if nobody with teacher access ever returns).
   */
  handleParticipantLeft(params: {
    meetingId: string;
    room: Room;
    participantId: string;
    scheduledStart: Date | null;
    scheduledDurationMinutes: number | null;
    now?: Date;
    kickAllParticipants: () => Promise<void>;
    deleteMeetingRoom: (meetingId: string) => void;
  }): void {
    const {
      meetingId,
      room,
      participantId,
      scheduledStart,
      scheduledDurationMinutes,
      now,
      kickAllParticipants,
      deleteMeetingRoom,
    } = params;

    const participant = room.participants.get(participantId);
    room.participants.delete(participantId);

    const teacherLeft =
      participant?.role === "teacher" || room.connectedTeachers.has(participantId);
    if (!teacherLeft) return;

    room.connectedTeachers.delete(participantId);
    if (room.connectedTeachers.size > 0) return;

    if (scheduledStart) {
      const windowEnd = scheduledWindowEnd(scheduledStart, scheduledDurationMinutes);
      const at = now ?? new Date();
      if (at.getTime() < windowEnd.getTime()) {
        this.logger.log(
          `[meeting-room-service] last teacher left ${meetingId} within the scheduled window — meeting stays up, no grace timer`,
        );
        return;
      }
    }

    if (room.allTeachersLeftTimer) {
      clearTimeout(room.allTeachersLeftTimer);
    }

    this.logger.log(
      `[meeting-room-service] all teachers left ${meetingId}, starting ${this.teacherGracePeriodMs}ms grace`,
    );

    room.allTeachersLeftTimer = setTimeout(() => {
      room.allTeachersLeftTimer = undefined;
      this.teardownMeeting({
        meetingId,
        room,
        reason: "grace_expired",
        ops: { kickAllParticipants, deleteMeetingRoom },
      }).catch((error) => {
        this.logger.error(
          `[meeting-room-service] grace-timeout teardown failed for ${meetingId}:`,
          error,
        );
      });
    }, this.teacherGracePeriodMs);
  }
}
