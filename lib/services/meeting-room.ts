import { MeetingRoomService } from "./meeting-room-service";
import { recordingService } from "./recording-service";

export const meetingRoomService = new MeetingRoomService({ recording: recordingService });
