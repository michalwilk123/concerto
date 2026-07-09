/**
 * Ensure every group has the default starter folder tree
 * (Repertoires/... and Media/{Photos,Videos,Audio}).
 * Idempotent: safe to re-run, never creates duplicates.
 * Run with: bun run db:seed-folder-template
 */
import { db } from "@/db";
import { group } from "@/db/schema";
import { applyDefaultFolderTemplate } from "@/lib/services/folder-template";

const groups = await db.select({ id: group.id, name: group.name }).from(group);

for (const g of groups) {
  await applyDefaultFolderTemplate(g.id);
  console.log(`Ensured default folders for "${g.name}" (${g.id})`);
}

console.log(`Done: ${groups.length} group(s).`);
process.exit(0);
