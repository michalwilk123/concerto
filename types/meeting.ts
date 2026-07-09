export type AccessPolicy = "link" | "signed_in" | "assigned";
export type EntryPolicy = "after_host" | "at_start" | "anytime";

export interface Meeting {
  id: string;
  name: string;
  groupId: string;
  accessPolicy: AccessPolicy;
  entryPolicy: EntryPolicy;
  requiresApproval: boolean;
  scheduledStart: string | null;
  scheduledEnd: string | null;
  scheduleTimezone: string | null;
  folderId: string | null;
  createdAt: string;
  // Only present on the detail (GET /api/meetings/[id]) response.
  participantUserIds?: string[];
}
