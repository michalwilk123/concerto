import { and, eq, isNull } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/db";
import { folder } from "@/db/schema";

interface FolderTemplateNode {
  name: string;
  children?: FolderTemplateNode[];
}

// Name of the template's root "Repertoires" folder, also the parent under
// which meeting folders are lazily created (see meeting-files-service.ts).
export const REPERTOIRES_ROOT_NAME = "Repertoires";

// Names are intentionally plain English and stored as-is: folder names are
// user-editable data, not translation keys, so they must never go through
// the translation system.
export const DEFAULT_FOLDER_TEMPLATE: FolderTemplateNode[] = [
  {
    name: REPERTOIRES_ROOT_NAME,
    children: [
      {
        name: "Repertoire A",
        children: [
          {
            name: "Tune A",
            children: [{ name: "Sheet music" }, { name: "Audio" }, { name: "Video" }],
          },
        ],
      },
      { name: "Repertoire B" },
      { name: "Repertoire C" },
    ],
  },
  {
    name: "Media",
    children: [{ name: "Photos" }, { name: "Videos" }, { name: "Audio" }],
  },
];

// Returns the existing folder's id if a same-named group folder already
// exists under the parent, otherwise creates it. There is no DB unique
// constraint on (groupId, parentId, name), so uniqueness is enforced here,
// mirroring the check in POST /api/folders.
//
// Exported for reuse by lib/services/meeting-files-service.ts, which needs
// to find-or-create the group's "Repertoires" root folder before lazily
// creating a meeting's Repertoires/<meeting name> folder underneath it.
export async function ensureFolder(
  groupId: string,
  parentId: string | null,
  name: string,
): Promise<string> {
  const parentCondition = parentId ? eq(folder.parentId, parentId) : isNull(folder.parentId);

  const [existing] = await db
    .select({ id: folder.id })
    .from(folder)
    .where(
      and(
        eq(folder.groupId, groupId),
        eq(folder.name, name),
        parentCondition,
        isNull(folder.meetingId),
      ),
    )
    .limit(1);

  if (existing) return existing.id;

  const id = nanoid();
  await db.insert(folder).values({ id, name, groupId, parentId });
  return id;
}

async function applyNodes(
  groupId: string,
  parentId: string | null,
  nodes: FolderTemplateNode[],
): Promise<void> {
  for (const node of nodes) {
    const id = await ensureFolder(groupId, parentId, node.name);
    if (node.children?.length) {
      await applyNodes(groupId, id, node.children);
    }
  }
}

// Idempotent: re-running skips folders that already exist (matched by name
// within the same parent), so no duplicates are ever created.
export async function applyDefaultFolderTemplate(groupId: string): Promise<void> {
  await applyNodes(groupId, null, DEFAULT_FOLDER_TEMPLATE);
}
