import { test } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

function readRoute(relativePath: string): string {
  return readFileSync(join(process.cwd(), relativePath), "utf-8");
}

test("file upload route requires group member (not teacher)", () => {
  const src = readRoute("app/api/files/upload/route.ts");
  assert.ok(src.includes("requireGroupMember"), "should use requireGroupMember");
  assert.ok(!src.includes("requireGroupTeacher"), "should not use requireGroupTeacher");
});

test("file route supports request-based auth for mobile clients", () => {
  const src = readRoute("app/api/files/route.ts");
  assert.ok(src.includes("getSessionFromRequest"), "should resolve auth from the request");
  assert.ok(
    src.includes("requireGroupMember(groupId, session)"),
    "GET file access should accept Bearer auth",
  );
});

test("meeting-files POST route requires group member for upload", () => {
  const src = readRoute("app/api/meeting-files/route.ts");
  // POST handler uses requireGroupMember for upload
  // DELETE/PATCH still use requireGroupTeacher
  assert.ok(src.includes("requireGroupMember"), "should use requireGroupMember");
  assert.ok(
    src.includes("requireGroupTeacher"),
    "should still use requireGroupTeacher for delete/rename",
  );
});

test("recordings route requires group teacher (not just member)", () => {
  const src = readRoute("app/api/recordings/route.ts");
  assert.ok(src.includes("requireGroupTeacher"), "should use requireGroupTeacher");
  assert.ok(!src.includes("requireGroupMember"), "should not use requireGroupMember");
});

test("file delete routes still require group teacher", () => {
  // meeting-files DELETE uses requireGroupTeacher
  const meetingFilesSrc = readRoute("app/api/meeting-files/route.ts");
  // Find the DELETE handler and verify it uses requireGroupTeacher
  const deleteSection = meetingFilesSrc.slice(
    meetingFilesSrc.indexOf("export async function DELETE"),
  );
  assert.ok(
    deleteSection.includes("requireGroupTeacher"),
    "meeting-files DELETE should require teacher",
  );
});

test("meeting create route requires group teacher", () => {
  const src = readRoute("app/api/room/create/route.ts");
  assert.ok(src.includes("requireGroupTeacher"), "meeting create should require teacher");
});

test("calendar feed route requires group membership", () => {
  const src = readRoute("app/api/calendar/route.ts");
  assert.ok(src.includes("requireGroupMember"), "calendar feed should use requireGroupMember");
  assert.ok(
    !src.includes("requireGroupTeacher") && !src.includes("requireAdmin"),
    "calendar feed is read-only and should not require elevated access",
  );
});

test("event create route requires group teacher for group events and admin for general events", () => {
  const src = readRoute("app/api/events/route.ts");
  assert.ok(src.includes("requireGroupTeacher"), "group events should require requireGroupTeacher");
  assert.ok(
    src.includes("requireAdmin"),
    "general (groupId null) events should require requireAdmin",
  );
  // The branch must actually be conditioned on groupId, not just present anywhere.
  assert.ok(
    /groupId === null\s*\?\s*await requireAdmin\(\)\s*:\s*await requireGroupTeacher\(groupId\)/.test(
      src,
    ),
    "permission must branch on groupId === null (general -> admin, else -> group teacher)",
  );
});

test("event [id] route PATCH/DELETE require group teacher or admin based on the event's own groupId", () => {
  const src = readRoute("app/api/events/[id]/route.ts");
  assert.ok(src.includes("requireGroupTeacher"), "group events should require requireGroupTeacher");
  assert.ok(src.includes("requireAdmin"), "general events should require requireAdmin");
  assert.ok(
    src.includes("PATCH") && src.includes("DELETE"),
    "route should handle both PATCH and DELETE",
  );
  // Scoped to just the PATCH/DELETE handler bodies (not the whole file) so the
  // GET handler's intentional requireGroupMember read-auth (see the next
  // test) doesn't trip this write-access check.
  const patchStart = src.indexOf("export async function PATCH");
  const deleteStart = src.indexOf("export async function DELETE");
  assert.ok(patchStart !== -1 && deleteStart !== -1, "PATCH and DELETE handlers should be present");
  const sections: [string, string][] = [
    ["PATCH", src.slice(patchStart, deleteStart)],
    ["DELETE", src.slice(deleteStart)],
  ];
  for (const [name, section] of sections) {
    assert.ok(
      section.includes("requireEventWriteAccess"),
      `${name} should gate on requireEventWriteAccess (teacher/admin)`,
    );
    assert.ok(
      !section.includes("requireGroupMember("),
      `${name} should not merely require membership`,
    );
  }
});

test("event [id] route GET requires group membership for group events and plain auth for general events", () => {
  const src = readRoute("app/api/events/[id]/route.ts");
  const getStart = src.indexOf("export async function GET");
  assert.ok(getStart !== -1, "route should export a GET handler");
  const patchStart = src.indexOf("export async function PATCH");
  const getSection = src.slice(getStart, patchStart === -1 ? undefined : patchStart);
  assert.ok(
    getSection.includes("requireGroupMember"),
    "GET should require group membership for group events",
  );
  assert.ok(
    getSection.includes("requireAuth"),
    "GET should fall back to requireAuth for general (groupId null) events",
  );
});
