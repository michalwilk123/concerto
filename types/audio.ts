export interface AudioDoc {
  id: string;
  groupId: string;
  meetingId: string;
  name: string;
  startedById: string | null;
  startedAt: string;
  endedAt: string | null;
  finalizedAt: string | null;
  durationSec: number | null;
  fileSize: number | null;
  r2Key: string | null;
  mimeType: string | null;
  status: string;
  partial: boolean;
  failureReason: string | null;
  uploadId: string | null;
  recorderSessionId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AudioWithNames extends AudioDoc {
  meetingName: string | null;
  startedByName: string | null;
}

// Narrow wire type for GET /api/audio — exactly the fields the list endpoint
// returns (deliberately narrower than AudioWithNames, which also carries
// r2Key/uploadId/recorderSessionId/etc that the list response never exposes).
export interface AudioListItem {
  id: string;
  name: string;
  meetingId: string;
  meetingName: string | null;
  startedById: string | null;
  startedByName: string | null;
  startedAt: string;
  endedAt: string | null;
  durationSec: number | null;
  fileSize: number | null;
  status: string;
  partial: boolean;
  failureReason: string | null;
  createdAt: string;
}
