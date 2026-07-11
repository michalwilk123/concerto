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
  // Only present on the detail (GET /api/meetings/[id]) response.
  participantUserIds?: string[];
}
