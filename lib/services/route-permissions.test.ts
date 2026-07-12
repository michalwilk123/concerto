import { test } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createParticipantToken, verifyParticipantToken } from "@/lib/participant-token.mjs";

function readRoute(relativePath: string): string {
  return readFileSync(join(process.cwd(), relativePath), "utf-8");
}

test("file upload route uses the dedicated upload-access gate", () => {
  const src = readRoute("app/api/files/upload/route.ts");
  assert.ok(src.includes("requireGroupUploadAccess"), "should use requireGroupUploadAccess");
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

test("calendar feed derives all accessible groups from the authenticated user", () => {
  const src = readRoute("app/api/calendar/route.ts");
  assert.ok(src.includes("requireAuth"), "calendar feed should require an authenticated user");
  assert.ok(
    src.includes('session.user.role === "admin"') && src.includes("groupMember.userId"),
    "admins should see all groups and other users only their memberships",
  );
  assert.ok(
    !src.includes('searchParams.get("groupId")'),
    "calendar scope must not come from a caller-provided groupId",
  );
  assert.ok(
    src.includes("inArray(meeting.groupId, teacherGroupIds)"),
    "teachers should see every scheduled meeting in groups they teach",
  );
  assert.ok(
    src.includes('inArray(meeting.accessPolicy, ["link", "signed_in"])') &&
      src.includes("inArray(meeting.groupId, groupIds)"),
    "members should see link and signed-in meetings only in their groups",
  );
  assert.ok(
    src.includes('eq(meeting.accessPolicy, "assigned")') &&
      src.includes("eq(meetingParticipant.userId, session.user.id)"),
    "assigned meetings should require a direct participant assignment even outside memberships",
  );
  assert.ok(
    src.includes("lt(meeting.scheduledStart, window.to)") &&
      src.includes("gte(meeting.scheduledStart, earliestOverlappingMeetingStart)"),
    "the meeting query should bound candidates to possible overlaps with the requested window",
  );

  const service = readRoute("lib/services/calendar-service.ts");
  assert.ok(
    service.includes("lt(calendarEvent.startAt, winTo)") &&
      service.includes("gte(calendarEvent.startAt, earliestOverlappingStart)"),
    "the event query should avoid loading non-recurring history outside possible overlap",
  );
});

test("calendar creation is offered for manageable groups and submits the selected group", () => {
  const panel = readRoute("components/calendar/CalendarPanel.tsx");
  const form = readRoute("components/calendar/EventFormModal.tsx");
  assert.ok(
    panel.includes("const canCreate = manageableGroups.length > 0"),
    "creation should be available when the viewer manages at least one group",
  );
  assert.ok(
    form.includes('mode === "create" && (') &&
      form.includes("manageableGroups.map((group)") &&
      form.includes("setSelectedGroupId(value)"),
    "create mode should render a group selector limited to manageable groups",
  );
  assert.ok(
    form.includes("groupId: selectedGroupId") &&
      form.includes("manageableGroups.some((group) => group.id === selectedGroupId)"),
    "the selected group should be validated and submitted",
  );
});

test("event create route requires group teacher and rejects missing/null groupId (no general events)", () => {
  const src = readRoute("app/api/events/route.ts");
  assert.ok(src.includes("requireGroupTeacher"), "should require requireGroupTeacher");
  assert.ok(
    !src.includes("requireAdmin"),
    "general (platform-wide) events are gone — no admin-only branch should remain",
  );
  assert.ok(
    /typeof groupId !== "string"/.test(src),
    "groupId must be validated as a required string (general events, groupId null, are rejected)",
  );
});

test("event [id] route PATCH/DELETE require group teacher based on the event's own groupId (no general events)", () => {
  const src = readRoute("app/api/events/[id]/route.ts");
  assert.ok(src.includes("requireGroupTeacher"), "group events should require requireGroupTeacher");
  assert.ok(
    !src.includes("requireAdmin"),
    "general (platform-wide) events are gone — no admin-only branch should remain",
  );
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

test("audio list route requires group member (anonymous -> 401, non-member -> 403)", () => {
  const src = readRoute("app/api/audio/route.ts");
  // requireGroupMember internally 401s an anonymous caller and 403s a
  // non-member before any row data is touched.
  assert.ok(src.includes("requireGroupMember"), "should use requireGroupMember");
  assert.ok(!src.includes("requireGroupTeacher"), "list should not require teacher access");
});

test("audio url route checks auth before the row lookup, then requires group membership", () => {
  const src = readRoute("app/api/audio/[id]/url/route.ts");
  assert.ok(src.includes("requireAuth"), "should call requireAuth so anonymous callers get 401");
  assert.ok(
    src.includes("requireGroupMember"),
    "should require group membership (403 for non-members)",
  );
  assert.ok(!src.includes("requireGroupTeacher"), "url route should not require teacher access");

  // Search call-sites (not the import statement, which lists every helper up
  // front regardless of call order) to verify the actual runtime ordering.
  const authIdx = src.indexOf("await requireAuth()");
  const rowIdx = src.indexOf("await getAudioById(id)");
  const memberIdx = src.indexOf("requireGroupMember(row.groupId");
  assert.ok(
    authIdx !== -1 && rowIdx !== -1 && memberIdx !== -1 && authIdx < rowIdx && rowIdx < memberIdx,
    "auth must run before the row lookup (401 before 404), and the row lookup before the " +
      "group-membership check (404 for a missing id before 403)",
  );
});

test("audio delete route checks auth before the row lookup, then requires group teacher (not just member)", () => {
  const src = readRoute("app/api/audio/[id]/route.ts");
  assert.ok(src.includes("requireAuth"), "should call requireAuth so anonymous callers get 401");
  assert.ok(
    src.includes("requireGroupTeacher"),
    "delete should require teacher access (403 for a student member)",
  );
  assert.ok(!src.includes("requireGroupMember"), "delete should not accept plain group membership");

  // Search call-sites (not the import statement, which lists every helper up
  // front regardless of call order) to verify the actual runtime ordering.
  const authIdx = src.indexOf("await requireAuth()");
  const rowIdx = src.indexOf("await getAudioById(id)");
  const teacherIdx = src.indexOf("requireGroupTeacher(row.groupId");
  assert.ok(
    authIdx !== -1 && rowIdx !== -1 && teacherIdx !== -1 && authIdx < rowIdx && rowIdx < teacherIdx,
    "auth must run before the row lookup (401 before 404), and the row lookup before the " +
      "teacher check (404 for a missing id before 403)",
  );
});

test("event [id] route GET requires group membership (no general events, so no requireAuth fallback)", () => {
  const src = readRoute("app/api/events/[id]/route.ts");
  const getStart = src.indexOf("export async function GET");
  assert.ok(getStart !== -1, "route should export a GET handler");
  const patchStart = src.indexOf("export async function PATCH");
  const getSection = src.slice(getStart, patchStart === -1 ? undefined : patchStart);
  assert.ok(
    getSection.includes("requireGroupMember"),
    "GET should require group membership for group events",
  );
});

test("participant-token route requires auth (cookie or Bearer) before minting", () => {
  const src = readRoute("app/api/room/participant-token/route.ts");
  assert.ok(
    src.includes("getSessionFromRequest"),
    "should resolve auth from the request so a Bearer session token works (mobile WebView, no cookie)",
  );
  assert.ok(
    src.includes("requireAuth(rawSession)"),
    "should reject an unauthenticated caller (no cookie, no valid Bearer token) with 401",
  );
  assert.ok(
    src.includes("requireGroupMember"),
    "non-'link' meetings should require group membership before minting a token",
  );
  assert.ok(
    src.includes("createParticipantToken"),
    "should mint the token via lib/participant-token.mjs, not hand-roll one",
  );

  // Auth must run before the mint — the meeting lookup and membership check
  // happen strictly between them.
  const authIdx = src.indexOf("requireAuth(rawSession)");
  const meetingLookupIdx = src.indexOf(".from(meeting)");
  const mintIdx = src.indexOf("createParticipantToken({");
  assert.ok(
    authIdx !== -1 && meetingLookupIdx !== -1 && mintIdx !== -1,
    "auth check, meeting lookup, and mint call should all be present",
  );
  assert.ok(
    authIdx < meetingLookupIdx && meetingLookupIdx < mintIdx,
    "auth must be checked, then the meeting looked up, before a token is ever minted",
  );
});

test("participant-token route mints a token that round-trips as a non-guest, session-scoped credential", () => {
  // Not a route-source assertion like the tests above — this exercises the
  // exact createParticipantToken call shape the route uses (isGuest: false,
  // userId set, role derived from group membership) against the real
  // create/verify pair, so a change to the payload contract on either side
  // fails a test instead of only surfacing at runtime in the meeting.
  const token = createParticipantToken({
    meetingId: "meet-participant-token-route",
    participantId: "participant-mobile-user",
    participantName: "Mobile User",
    role: "teacher",
    isGuest: false,
    userId: "user-mobile-1",
  });

  const payload = verifyParticipantToken(token);
  assert.ok(payload, "minted token should verify");
  assert.equal(payload.meetingId, "meet-participant-token-route");
  assert.equal(payload.isGuest, false);
  assert.equal(payload.userId, "user-mobile-1");
  assert.equal(payload.role, "teacher");
});
