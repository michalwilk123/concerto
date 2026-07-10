import * as observability from "@/lib/observability";
import type { Room } from "@/lib/room-store";
import type { Role } from "@/types/room";
import {
  type AccessPolicy,
  type EntryPolicy,
  evaluateMeetingGates,
  type MeetingGateActor,
} from "./meeting-gates";

type Logger = Pick<Console, "log" | "error">;

/** Same injectable-observability seam as RecordingService (recording-service.ts). */
export interface ObservabilitySink {
  captureError(params: Omit<observability.CaptureErrorParams, "source">): Promise<number | null>;
}

const defaultObservability: ObservabilitySink = {
  captureError: (params) => observability.captureError({ source: "meeting-room-service", ...params }),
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
  entryPolicy: EntryPolicy;
  requiresApproval: boolean;
  scheduledStart: Date | null;
}

export type JoinMeetingResult =
  | { status: "joined"; token: string }
  | { status: "waiting_for_host" }
  | { status: "waiting_for_approval" }
  | { status: "waiting_for_start"; scheduledStart: Date }
  | { status: "access_denied" };

export type ApproveParticipantResult =
  | { status: "approved"; token: string; role: Role }
  | { status: "not_in_waiting_room" };

export type KickParticipantResult =
  | { status: "kicked"; participantId: string }
  | { status: "no_active_session" }
  | { status: "participant_not_found" };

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

  async joinMeeting(params: {
    room: Room;
    participantName: string;
    participantId: string;
    meeting: JoinMeetingPolicy;
    actor: MeetingGateActor;
    userId?: string;
    /** Injectable clock for tests; defaults to the real current time. */
    now?: Date;
    createParticipant: () => Promise<{ token: string }>;
  }): Promise<JoinMeetingResult> {
    const { room, participantName, participantId, meeting, actor, userId, now, createParticipant } = params;

    const gate = evaluateMeetingGates({
      meeting,
      actor,
      hostPresent: room.connectedTeachers.size > 0,
      now: now ?? new Date(),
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
        // The pure gate only returns this reason when scheduledStart is set.
        return { status: "waiting_for_start", scheduledStart: meeting.scheduledStart as Date };
      }
      if (gate.reason === "waiting_for_host") {
        return { status: "waiting_for_host" };
      }
      return { status: "access_denied" };
    }

    const { token } = await createParticipant();
    return { status: "joined", token };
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
      ([customId, participant]) => customId === participantId || participant.rtkId === participantId,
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
    if (room.allTeachersLeftTimer) {
      clearTimeout(room.allTeachersLeftTimer);
      room.allTeachersLeftTimer = undefined;
    }

    await this.stopActiveRecording(meetingId);

    if (room.rtkMeetingId) {
      await kickAllParticipants();
    }

    deleteMeetingRoom(meetingId);
  }

  /**
   * Stop (not finalize) any active recording for a meeting. This is a CAS
   * UPDATE + notify only — finalize (remux/upload) continues async inside
   * RecordingService and is intentionally not awaited here so slow media
   * work never blocks room teardown.
   *
   * Shared by every "meeting ends" path: the explicit `endMeeting` call and
   * the implicit all-teachers-left grace-timeout teardown in
   * `handleParticipantLeft` — both must stop a live recording, not just the
   * one an admin explicitly triggers.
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

  handleParticipantLeft(params: {
    meetingId: string;
    room: Room;
    participantId: string;
    kickAllParticipants: (rtkMeetingId: string) => Promise<void>;
    deleteMeetingRoom: (meetingId: string) => void;
  }): void {
    const { meetingId, room, participantId, kickAllParticipants, deleteMeetingRoom } = params;

    const participant = room.participants.get(participantId);
    room.participants.delete(participantId);

    const teacherLeft =
      participant?.role === "teacher" || room.connectedTeachers.has(participantId);
    if (!teacherLeft) return;

    room.connectedTeachers.delete(participantId);
    if (room.connectedTeachers.size > 0) return;

    if (room.allTeachersLeftTimer) {
      clearTimeout(room.allTeachersLeftTimer);
    }

    this.logger.log(
      `[meeting-room-service] all teachers left ${meetingId}, starting ${this.teacherGracePeriodMs}ms grace`,
    );

    room.allTeachersLeftTimer = setTimeout(async () => {
      room.allTeachersLeftTimer = undefined;

      // The grace-timeout is an implicit "meeting ends" path (no explicit
      // endMeeting call), so it must stop a live recording itself — same
      // hook `endMeeting` uses, see `stopActiveRecording`.
      await this.stopActiveRecording(meetingId);

      try {
        if (room.rtkMeetingId) {
          await kickAllParticipants(room.rtkMeetingId);
        }
      } catch (error) {
        this.logger.error("[meeting-room-service] Failed to kick all participants:", error);
        // Teardown continues (room state is cleared in `finally` below)
        // while participants may remain connected to the RTK session.
        this.obs
          .captureError({
            event: "meeting.kick_all_failed",
            severity: "error",
            error,
            meetingId,
          })
          .catch(() => {});
      } finally {
        room.waitingRoom.clear();
        room.approvedTokens.clear();
        room.rejectedParticipants.clear();
        room.participants.clear();
        deleteMeetingRoom(meetingId);
      }
    }, this.teacherGracePeriodMs);
  }
}
