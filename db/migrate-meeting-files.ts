/**
 * One-time data migration: folds the old meeting-scoped file/folder
 * namespace (folder.meetingId / file.meetingId, S3 keys under
 * `meetings/<meetingId>/...`) into the group namespace, under
 * Repertoires/<meeting name> (meeting.filesFolderId).
 *
 * For every meeting that still has meetingId-scoped folder/file rows:
 *   1. Ensure its Repertoires/<meeting name> folder (getOrCreateMeetingFolder
 *      — creates the group's Repertoires root too if missing, applies the
 *      " (2)"/" (3)" collision suffix).
 *   2. Re-parent its meeting-scoped folders: clear folder.meetingId; for
 *      root-level ones (parentId IS NULL) point parentId at the new folder.
 *      Nested ones keep their existing parentId (already inside the tree
 *      being re-parented) — only their meetingId is cleared.
 *   3. Re-key its meeting-scoped files: copy the S3 object from the old
 *      `meetings/<meetingId>/[folderId/]filename` key to the new
 *      `<groupId>/<folderId>/filename` group-format key (folderId = the
 *      file's own folderId, or the new meeting folder if it was a
 *      meeting-root file), update the file row's id/folderId/meetingId in
 *      place (same UPDATE-the-PK pattern as moveFileById in
 *      lib/services/file-service.ts), then delete the old S3 object.
 *      Filename collisions in the destination folder get the same " (2)"
 *      suffix treatment as folders.
 *
 * Idempotent: a meeting with no remaining folder.meetingId/file.meetingId
 * rows is skipped entirely (nothing left to do) — safe to re-run.
 * Never touches rows where meetingId is already NULL (plain group files).
 *
 * Usage:
 *   bun --env-file=.env.local run db/migrate-meeting-files.ts --dry-run
 *   bun --env-file=.env.local run db/migrate-meeting-files.ts
 */
import { eq, isNotNull } from "drizzle-orm";
import { db } from "@/db";
import { file as fileTable, folder, meeting } from "@/db/schema";
import { getMimeFromExtension } from "@/lib/file-helpers";
import { copyObject, deleteObject, objectExists } from "@/lib/s3-client";
import { ensureFolder, REPERTOIRES_ROOT_NAME } from "@/lib/services/folder-template";
import { getOrCreateMeetingFolder } from "@/lib/services/meeting-files-service";

const DRY_RUN = process.argv.includes("--dry-run");

function groupS3Key(groupId: string, folderId: string, filename: string): string {
  return `${groupId}/${folderId}/${filename}`;
}

// Picks a sibling-unique filename within a target S3 folder, case-sensitive
// (S3 keys are case-sensitive; DB names just follow whatever key wins),
// appending " (2)", " (3)", ... on collision. Mirrors
// meeting-files-service.ts's uniqueSiblingName but checks S3 object
// existence directly since we're placing an object, not a folder row.
async function uniqueFileName(
  groupId: string,
  folderId: string,
  baseName: string,
): Promise<string> {
  const dot = baseName.lastIndexOf(".");
  const stem = dot > 0 ? baseName.slice(0, dot) : baseName;
  const ext = dot > 0 ? baseName.slice(dot) : "";

  let candidate = baseName;
  let n = 2;
  while (await objectExists(groupS3Key(groupId, folderId, candidate))) {
    candidate = `${stem} (${n})${ext}`;
    n++;
  }
  return candidate;
}

// Read-only preview of what getOrCreateMeetingFolder would name the folder,
// without creating anything — used for --dry-run reporting only. We
// deliberately don't create the Repertoires root just to preview a name, so
// this just reports the intended path; the actual " (2)"/" (3)" suffixing
// happens for real in the live run, against the true sibling set at that
// time. This is a preview, not a guarantee.
function previewMeetingFolderName(meetingName: string): string {
  return `${REPERTOIRES_ROOT_NAME}/${meetingName}`;
}

async function migrateMeeting(meetingId: string, meetingName: string, groupId: string) {
  const folderRows = await db.select().from(folder).where(eq(folder.meetingId, meetingId));
  const fileRows = await db.select().from(fileTable).where(eq(fileTable.meetingId, meetingId));

  if (folderRows.length === 0 && fileRows.length === 0) {
    console.log(`  [skip] "${meetingName}" (${meetingId}): nothing to migrate`);
    return;
  }

  console.log(
    `  "${meetingName}" (${meetingId}): ${folderRows.length} folder(s), ${fileRows.length} file(s)`,
  );

  if (DRY_RUN) {
    console.log(`    would ensure folder: ${previewMeetingFolderName(meetingName)}`);
    for (const f of folderRows) {
      console.log(
        `    would re-parent folder "${f.name}" (${f.id})${f.parentId ? "" : " -> new meeting folder"}, clear meetingId`,
      );
    }
    for (const f of fileRows) {
      const destFolderNote = f.folderId ? `folder ${f.folderId}` : "new meeting folder";
      console.log(
        `    would move file "${f.name}" (${f.id}) -> ${destFolderNote}, clear meetingId`,
      );
    }
    return;
  }

  const { folderId: meetingFolderId } = await getOrCreateMeetingFolder(meetingId);
  console.log(`    folder: ${meetingFolderId}`);

  for (const f of folderRows) {
    const newParentId = f.parentId ?? meetingFolderId;
    await db
      .update(folder)
      .set({ parentId: newParentId, meetingId: null })
      .where(eq(folder.id, f.id));
    console.log(`    re-parented folder "${f.name}" (${f.id}) under ${newParentId}`);
  }

  for (const f of fileRows) {
    const destFolderId = f.folderId ?? meetingFolderId;
    const oldKey = f.id; // meetings/<meetingId>/[folderId/]filename
    const safeName = await uniqueFileName(groupId, destFolderId, f.name);
    const newKey = groupS3Key(groupId, destFolderId, safeName);

    await copyObject(oldKey, newKey);
    await db
      .update(fileTable)
      .set({
        id: newKey,
        name: safeName,
        folderId: destFolderId,
        meetingId: null,
        mimeType: f.mimeType || getMimeFromExtension(safeName),
      })
      .where(eq(fileTable.id, oldKey));
    await deleteObject(oldKey);
    console.log(`    moved file "${f.name}" (${oldKey}) -> ${newKey}`);
  }
}

async function main() {
  console.log(`Meeting files migration ${DRY_RUN ? "(DRY RUN — no writes)" : "(LIVE)"}`);

  const meetingIds = new Set<string>();
  for (const row of await db
    .select({ meetingId: folder.meetingId })
    .from(folder)
    .where(isNotNull(folder.meetingId))) {
    if (row.meetingId) meetingIds.add(row.meetingId);
  }
  for (const row of await db
    .select({ meetingId: fileTable.meetingId })
    .from(fileTable)
    .where(isNotNull(fileTable.meetingId))) {
    if (row.meetingId) meetingIds.add(row.meetingId);
  }

  if (meetingIds.size === 0) {
    console.log("No meeting-scoped folders or files found. Nothing to do.");
    process.exit(0);
  }

  console.log(`Found ${meetingIds.size} meeting(s) with meeting-scoped files/folders.`);

  // Ensure every group that needs one has its Repertoires root ready before
  // we start per-meeting work, so getOrCreateMeetingFolder's ensureFolder
  // call always hits a warm/consistent root. (Not strictly required —
  // ensureFolder is idempotent and called per-meeting anyway — but avoids
  // redundant lookups across meetings sharing a group.)
  const meetingRows = await db
    .select({ id: meeting.id, name: meeting.name, groupId: meeting.groupId })
    .from(meeting);
  const meetingById = new Map(meetingRows.map((m) => [m.id, m]));

  if (!DRY_RUN) {
    const groupIds = new Set<string>();
    for (const id of meetingIds) {
      const m = meetingById.get(id);
      if (m) groupIds.add(m.groupId);
    }
    for (const groupId of groupIds) {
      await ensureFolder(groupId, null, REPERTOIRES_ROOT_NAME);
    }
  }

  for (const meetingId of meetingIds) {
    const m = meetingById.get(meetingId);
    if (!m) {
      console.log(
        `  [warn] meeting ${meetingId} referenced by folder/file rows no longer exists — skipping`,
      );
      continue;
    }
    await migrateMeeting(meetingId, m.name, m.groupId);
  }

  console.log(DRY_RUN ? "Dry run complete. No changes made." : "Migration complete.");
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
