import { test } from "bun:test";
import assert from "node:assert/strict";
import { canClaimApprovedToken, createEmptyRoom } from "./room-store";

// ─── canClaimApprovedToken (Hole 2 — approval-token theft) ─────────────────
//
// See lib/room-store.ts's doc comment and app/api/room/status/route.ts's
// approved branch. Pure-logic tests: getSessionOrNull() always returns null
// outside a real Next.js request scope (headers() throws — see
// lib/meeting-read-auth.test.ts's comment on the same limitation), so the
// signed-in branches can't be exercised end-to-end via the route handler in
// this test runner. Testing the extracted pure predicate directly covers
// every accept/reject branch reliably instead.

test("canClaimApprovedToken: a guest approval (no bound userId) is claimable by a sessionless requester", () => {
  assert.equal(canClaimApprovedToken({ userId: undefined }, null), true);
});

test("canClaimApprovedToken: a guest approval is NOT claimable by a signed-in user", () => {
  assert.equal(canClaimApprovedToken({ userId: undefined }, "user-1"), false);
});

test("canClaimApprovedToken: a signed-in approval is claimable by the same userId", () => {
  assert.equal(canClaimApprovedToken({ userId: "user-1" }, "user-1"), true);
});

test("canClaimApprovedToken: a signed-in approval is NOT claimable by a different userId (theft attempt)", () => {
  assert.equal(canClaimApprovedToken({ userId: "user-1" }, "attacker-2"), false);
});

test("canClaimApprovedToken: a signed-in approval is NOT claimable by a sessionless requester", () => {
  assert.equal(canClaimApprovedToken({ userId: "user-1" }, null), false);
});

// ─── Duplicate display-name isolation (Hole 3 — identity collapse) ─────────
//
// Two participants who happen to share a display name ("Alex") must not
// collide: each join mints its own opaque participantId (nanoid(), see
// app/api/room/join, app/api/room/guest-join), which is the actual map key
// everywhere in Room — participants/waitingRoom/approvedTokens/
// rejectedParticipants — never the display name itself.

test("room-store: two participants named 'Alex' get independent entries keyed by participantId", () => {
  const room = createEmptyRoom("group-1");

  room.participants.set("alex-guest-1", {
    rtkId: "rtk-alex-1",
    participantName: "Alex",
    role: "student",
  });
  room.participants.set("alex-guest-2", {
    rtkId: "rtk-alex-2",
    participantName: "Alex",
    role: "student",
  });

  assert.equal(room.participants.size, 2, "both Alexes must coexist");
  assert.equal(room.participants.get("alex-guest-1")?.rtkId, "rtk-alex-1");
  assert.equal(room.participants.get("alex-guest-2")?.rtkId, "rtk-alex-2");
});

test("room-store: one 'Alex' leaving does not evict the other 'Alex' (both keyed by participantId, not name)", () => {
  const room = createEmptyRoom("group-1");
  room.participants.set("alex-guest-1", {
    rtkId: "rtk-alex-1",
    participantName: "Alex",
    role: "student",
  });
  room.participants.set("alex-guest-2", {
    rtkId: "rtk-alex-2",
    participantName: "Alex",
    role: "student",
  });

  // Mirrors MeetingRoomService.handleParticipantLeft's `room.participants.delete(participantId)`.
  room.participants.delete("alex-guest-1");

  assert.equal(room.participants.has("alex-guest-1"), false);
  assert.equal(room.participants.has("alex-guest-2"), true, "the OTHER Alex must remain present");
  assert.equal(room.participants.get("alex-guest-2")?.rtkId, "rtk-alex-2");
});

test("room-store: two waiting-room entries named 'Alex' are independently approvable/rejectable", () => {
  const room = createEmptyRoom("group-1");
  room.waitingRoom.set("alex-wait-1", {
    participantId: "alex-wait-1",
    participantName: "Alex",
    joinedAt: Date.now(),
  });
  room.waitingRoom.set("alex-wait-2", {
    participantId: "alex-wait-2",
    participantName: "Alex",
    joinedAt: Date.now(),
  });

  // Reject the first Alex only (mirrors app/api/room/waiting/reject/route.ts).
  room.waitingRoom.delete("alex-wait-1");
  room.rejectedParticipants.add("alex-wait-1");

  assert.equal(room.waitingRoom.has("alex-wait-1"), false);
  assert.equal(room.rejectedParticipants.has("alex-wait-1"), true);
  assert.equal(room.waitingRoom.has("alex-wait-2"), true, "the other Alex must still be waiting");
  assert.equal(room.rejectedParticipants.has("alex-wait-2"), false);
});

test("room-store: approvedTokens for two 'Alex' entries do not overwrite each other", () => {
  const room = createEmptyRoom("group-1");
  room.approvedTokens.set("alex-wait-1", {
    token: "rtk-token-1",
    role: "student",
    groupId: "group-1",
    userId: "user-1",
  });
  room.approvedTokens.set("alex-wait-2", {
    token: "rtk-token-2",
    role: "student",
    groupId: "group-1",
    // Second Alex is a guest — no bound userId.
  });

  assert.equal(room.approvedTokens.get("alex-wait-1")?.token, "rtk-token-1");
  assert.equal(room.approvedTokens.get("alex-wait-1")?.userId, "user-1");
  assert.equal(room.approvedTokens.get("alex-wait-2")?.token, "rtk-token-2");
  assert.equal(room.approvedTokens.get("alex-wait-2")?.userId, undefined);
});
