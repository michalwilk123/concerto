import type { Room } from "@/lib/room-store";
import type { Role } from "@/types/room";
import {
  type AccessPolicy,
  type EntryPolicy,
  evaluateMeetingGates,
  type MeetingGateActor,
} from "./meeting-gates";

type Logger = Pick<Console, "log" | "error">;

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
}

export class MeetingRoomService {
  private readonly teacherGracePeriodMs: number;
  private readonly logger: Logger;

  constructor(options: MeetingRoomServiceOptions = {}) {
    this.teacherGracePeriodMs = options.teacherGracePeriodMs ?? 15_000;
    this.logger = options.logger ?? console;
  }

  async joinMeeting(params: {
    room: Room;
    participantName: string;
    meeting: JoinMeetingPolicy;
    actor: MeetingGateActor;
    userId?: string;
    /** Injectable clock for tests; defaults to the real current time. */
    now?: Date;
    createParticipant: () => Promise<{ token: string }>;
  }): Promise<JoinMeetingResult> {
    const { room, participantName, meeting, actor, userId, now, createParticipant } = params;

    const gate = evaluateMeetingGates({
      meeting,
      actor,
      hostPresent: room.connectedTeachers.size > 0,
      now: now ?? new Date(),
    });

    if (!gate.allowed) {
      if (gate.reason === "waiting_for_approval") {
        if (!room.waitingRoom.has(participantName)) {
          room.waitingRoom.set(participantName, {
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
    role: Role;
    createParticipant: () => Promise<{ token: string }>;
  }): Promise<ApproveParticipantResult> {
    const { room, participantName, role, createParticipant } = params;
    const waitingEntry = room.waitingRoom.get(participantName);
    if (!waitingEntry) {
      return { status: "not_in_waiting_room" };
    }

    const { token } = await createParticipant();
    room.waitingRoom.delete(participantName);
    return { status: "approved", token, role };
  }

  async kickParticipant(params: {
    room: Room;
    participantName: string;
    listParticipants: () => Promise<Array<{ id: string; name: string }>>;
    kickParticipants: (participantIds: string[]) => Promise<void>;
  }): Promise<KickParticipantResult> {
    const { room, participantName, listParticipants, kickParticipants } = params;
    if (!room.rtkMeetingId) {
      return { status: "no_active_session" };
    }

    let participantId = room.participants.get(participantName)?.rtkId;
    if (!participantId) {
      const participants = await listParticipants();
      participantId = participants.find((participant) => participant.name === participantName)?.id;
      if (!participantId) {
        return { status: "participant_not_found" };
      }
    }

    await kickParticipants([participantId]);
    room.participants.delete(participantName);
    room.connectedTeachers.delete(participantName);
    return { status: "kicked", participantId };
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

    if (room.rtkMeetingId) {
      await kickAllParticipants();
    }

    deleteMeetingRoom(meetingId);
  }

  handleParticipantJoined(params: { room: Room; participantName: string }): void {
    const { room, participantName } = params;
    const participant = room.participants.get(participantName);
    if (participant?.role !== "teacher") return;

    room.connectedTeachers.add(participantName);
    if (room.allTeachersLeftTimer) {
      clearTimeout(room.allTeachersLeftTimer);
      room.allTeachersLeftTimer = undefined;
    }
  }

  handleParticipantLeft(params: {
    meetingId: string;
    room: Room;
    participantName: string;
    kickAllParticipants: (rtkMeetingId: string) => Promise<void>;
    deleteMeetingRoom: (meetingId: string) => void;
  }): void {
    const { meetingId, room, participantName, kickAllParticipants, deleteMeetingRoom } = params;

    const participant = room.participants.get(participantName);
    room.participants.delete(participantName);

    const teacherLeft =
      participant?.role === "teacher" || room.connectedTeachers.has(participantName);
    if (!teacherLeft) return;

    room.connectedTeachers.delete(participantName);
    if (room.connectedTeachers.size > 0) return;

    if (room.allTeachersLeftTimer) {
      clearTimeout(room.allTeachersLeftTimer);
    }

    this.logger.log(
      `[meeting-room-service] all teachers left ${meetingId}, starting ${this.teacherGracePeriodMs}ms grace`,
    );

    room.allTeachersLeftTimer = setTimeout(async () => {
      room.allTeachersLeftTimer = undefined;

      try {
        if (room.rtkMeetingId) {
          await kickAllParticipants(room.rtkMeetingId);
        }
      } catch (error) {
        this.logger.error("[meeting-room-service] Failed to kick all participants:", error);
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
