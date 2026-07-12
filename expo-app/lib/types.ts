export interface Group {
  id: string;
  name: string;
  createdAt: string;
}

export type AccessPolicy = "link" | "signed_in" | "assigned";

export interface Meeting {
  id: string;
  name: string;
  groupId: string;
  accessPolicy: AccessPolicy;
  requiresApproval: boolean;
  scheduledStart: string | null;
  scheduledDurationMinutes: number | null;
  scheduleTimezone: string | null;
  folderId: string | null;
  createdAt: string;
}

export interface JoinRoomResponse {
  status:
    | "joined"
    | "waiting_for_host"
    | "waiting_for_approval"
    | "waiting_for_start"
    | "meeting_ended";
  token?: string;
  role?: "teacher" | "student";
  groupId?: string;
  scheduledStart?: string;
  opensAt?: string;
}

export interface MobileMeetingJoinResponse {
  participantId?: string;
  status:
    | "joined"
    | "waiting_for_host"
    | "waiting_for_approval"
    | "waiting_for_start"
    | "meeting_ended";
  authToken?: string;
  token?: string;
  role?: "teacher" | "student";
  groupId?: string;
  message?: string;
  rtkMeetingId?: string;
  scheduledStart?: string;
  opensAt?: string;
}

export interface StatusPollResponse {
  status:
    | "waiting_for_approval"
    | "approved"
    | "rejected"
    | "host_present"
    | "waiting_for_host"
    | "waiting_for_start"
    | "meeting_ended";
  token?: string;
  authToken?: string;
  role?: string;
  groupId?: string;
  scheduledStart?: string;
  opensAt?: string;
}

export type AudioRecordingStatus = "recording" | "processing" | "ready" | "failed";

// Mirrors GET /api/audio's row shape (app/api/audio/route.ts on the web side).
export interface AudioRecording {
  id: string;
  name: string;
  meetingId: string;
  meetingName: string;
  startedById: string | null;
  startedByName: string | null;
  startedAt: string;
  endedAt: string | null;
  durationSec: number | null;
  fileSize: number | null;
  status: AudioRecordingStatus;
  partial: boolean;
  failureReason: string | null;
  createdAt: string;
}

export interface FileWithUrl {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  groupId: string;
  folderId: string | null;
  meetingId: string | null;
  uploadedById: string | null;
  uploadedByName: string | null;
  createdAt: string;
  url: string;
}

export interface FolderDoc {
  id: string;
  name: string;
  groupId: string;
  parentId: string | null;
  meetingId: string | null;
  createdAt: string;
}

export interface ChatReaction {
  emoji: string;
  count: number;
  userNames: string[];
  reacted: boolean;
}

export interface ChatMessage {
  id: string;
  content: string;
  senderId: string;
  senderName: string;
  groupId: string;
  meetingId: string | null;
  reactions: ChatReaction[];
  createdAt: string;
}

// Mirrors the web client's components/calendar/types.ts (server contract:
// app/api/calendar/route.ts / lib/services/calendar-service.ts).
export type CalendarSource = "group_event" | "meeting";

/** One expanded occurrence as returned by GET /api/calendar. All-day events
 *  were removed from the product entirely — every occurrence is timed and
 *  carries a duration + color (see lib/calendar-colors.ts). */
export interface CalendarOccurrence {
  eventId: string;
  // ISO instant — the ORIGINAL (un-overridden) start of this occurrence.
  occurrenceStart: string;
  start: string;
  // Derived = start + durationMinutes. Read-only, never a write input.
  end: string;
  durationMinutes: number;
  // One of the EVENT_COLORS keys in lib/calendar-colors.ts; unknown values
  // fall back to "violet".
  color: string;
  title: string;
  description: string | null;
  // One of the CalendarEventType slugs for group_event, or "meeting".
  type: string;
  location: string | null;
  externalLink: string | null;
  meetingId: string | null;
  isRecurring: boolean;
  timezone: string;
  groupId: string;
  groupName: string;
  source: CalendarSource;
  // Only present when source === "meeting".
  accessPolicy?: AccessPolicy;
  requiresApproval?: boolean;
}
