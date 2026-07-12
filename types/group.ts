export interface Group {
  id: string;
  name: string;
  isDefault?: boolean;
  createdAt: string;
  memberCount?: number;
  /** The viewer's own per-group membership role, or null for a global admin
   *  without a membership row. */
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
