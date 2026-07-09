export interface Group {
  id: string;
  name: string;
  isDefault?: boolean;
  createdAt: string;
  memberCount?: number;
  /** Only present on GET /api/groups/[id] (single-group detail): the viewer's
   *  own per-group membership role, or null if they have no membership row
   *  (e.g. a global admin who isn't a member of this group). */
  myRole?: "teacher" | "student" | null;
}

export interface GroupMember {
  id: string;
  groupId: string;
  userId: string;
  role: "teacher" | "student";
  createdAt: string;
}

export interface GroupWithMembers extends Group {
  members: (GroupMember & { userName: string; userEmail: string })[];
}
