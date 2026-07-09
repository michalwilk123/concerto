import { and, eq, isNull } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/db";
import { folder, meeting } from "@/db/schema";
import { ensureFolder, REPERTOIRES_ROOT_NAME } from "@/lib/services/folder-template";

export interface MeetingFolderContext {
  groupId: string;
  folderId: string | null;
}

export interface MeetingFolderRef {
  groupId: string;
  folderId: string;
}

/**
 * Read-only resolution: returns the meeting's group and its linked files
 * folder id, or `folderId: null` if no folder has been created yet (nothing
 * has ever been uploaded/created via the meeting files tab). Returns `null`
 * if the meeting itself doesn't exist. Never creates anything — safe to call
 * from GET/list handlers.
 */
export async function getMeetingFolderContext(
  meetingId: string,
): Promise<MeetingFolderContext | null> {
  const [row] = await db
    .select({ groupId: meeting.groupId, filesFolderId: meeting.filesFolderId })
    .from(meeting)
    .where(eq(meeting.id, meetingId))
    .limit(1);
  if (!row) return null;
  return { groupId: row.groupId, folderId: row.filesFolderId ?? null };
}

/**
 * Picks a sibling-unique name under `parentId` (case-insensitive), appending
 * " (2)", " (3)", ... on collision. Unlike POST /api/folders' user-facing
 * 409-on-collision behavior, this path is never user-facing (lazy
 * auto-creation, or a one-way rename sync from a meeting rename) so it must
 * resolve silently instead of erroring.
 */
async function uniqueSiblingName(
  groupId: string,
  parentId: string,
  baseName: string,
  excludeFolderId?: string,
): Promise<string> {
  const siblings = await db
    .select({ id: folder.id, name: folder.name })
    .from(folder)
    .where(and(eq(folder.groupId, groupId), eq(folder.parentId, parentId)));
  const taken = new Set(
    siblings.filter((s) => s.id !== excludeFolderId).map((s) => s.name.toLowerCase()),
  );
  if (!taken.has(baseName.toLowerCase())) return baseName;
  let n = 2;
  while (taken.has(`${baseName} (${n})`.toLowerCase())) n++;
  return `${baseName} (${n})`;
}

/**
 * Finds-or-creates the meeting's Repertoires/<meeting name> folder (creating
 * the group's "Repertoires" root too if it's missing) and persists the link
 * on meeting.filesFolderId. Call this only from write paths (first
 * folder/file operation via the meeting files tab, or first upload) — never
 * from a plain GET/list.
 *
 * Concurrency: uses a conditional UPDATE ... WHERE files_folder_id IS NULL to
 * detect a lost race, cleaning up its own now-orphaned folder in that case
 * and returning the winner's folder instead. Good enough for this app's
 * traffic; not a full advisory lock.
 */
export async function getOrCreateMeetingFolder(meetingId: string): Promise<MeetingFolderRef> {
  const [row] = await db
    .select({ groupId: meeting.groupId, name: meeting.name, filesFolderId: meeting.filesFolderId })
    .from(meeting)
    .where(eq(meeting.id, meetingId))
    .limit(1);
  if (!row) throw new Error("Meeting not found");
  if (row.filesFolderId) return { groupId: row.groupId, folderId: row.filesFolderId };

  const repertoiresRootId = await ensureFolder(row.groupId, null, REPERTOIRES_ROOT_NAME);
  const name = await uniqueSiblingName(row.groupId, repertoiresRootId, row.name);
  const newFolderId = nanoid();
  await db.insert(folder).values({
    id: newFolderId,
    name,
    groupId: row.groupId,
    parentId: repertoiresRootId,
    meetingId: null,
  });

  const updated = await db
    .update(meeting)
    .set({ filesFolderId: newFolderId })
    .where(and(eq(meeting.id, meetingId), isNull(meeting.filesFolderId)))
    .returning({ filesFolderId: meeting.filesFolderId });

  if (updated.length === 0) {
    // Lost a concurrent race — another request already linked a folder.
    // Clean up the duplicate we just created and use theirs.
    const [current] = await db
      .select({ filesFolderId: meeting.filesFolderId })
      .from(meeting)
      .where(eq(meeting.id, meetingId))
      .limit(1);
    if (current?.filesFolderId) {
      await db.delete(folder).where(eq(folder.id, newFolderId));
      return { groupId: row.groupId, folderId: current.filesFolderId };
    }
  }

  return { groupId: row.groupId, folderId: newFolderId };
}

/**
 * One-way sync: renaming a meeting (PATCH /api/meetings/[id]) renames its
 * linked folder too, if one exists, applying the same silent collision-suffix
 * rule as creation. No-op if the meeting never got a folder. The reverse is
 * never true: renaming the folder via the file browser does not rename the
 * meeting.
 */
export async function renameLinkedFolderIfPresent(
  meetingId: string,
  newName: string,
): Promise<void> {
  const [row] = await db
    .select({ filesFolderId: meeting.filesFolderId })
    .from(meeting)
    .where(eq(meeting.id, meetingId))
    .limit(1);
  const folderId = row?.filesFolderId;
  if (!folderId) return;

  const [folderRow] = await db
    .select({ groupId: folder.groupId, parentId: folder.parentId })
    .from(folder)
    .where(eq(folder.id, folderId))
    .limit(1);
  if (!folderRow || !folderRow.parentId) return;

  const uniqueName = await uniqueSiblingName(
    folderRow.groupId,
    folderRow.parentId,
    newName,
    folderId,
  );
  await db.update(folder).set({ name: uniqueName }).where(eq(folder.id, folderId));
}
