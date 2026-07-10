import { test } from "bun:test";
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { db } from "@/db";
import { operationalError } from "@/db/schema";
import { createEmptyRoom, rooms } from "@/lib/room-store";
import { POST } from "./route";

// These tests exercise the guest (sessionless) path only: getSessionOrNull()
// always returns null outside a real Next.js request scope in this test
// runner (`headers()` throws — see lib/meeting-read-auth.test.ts's comment
// on the same limitation), which naturally matches how an anonymous
// requester is treated. The signed-in userId-mismatch branches are covered
// directly and reliably by lib/room-store.test.ts's canClaimApprovedToken
// unit tests instead — see this route's `canClaimApprovedToken` call.

function postRequest(body: unknown): NextRequest {
  return new NextRequest("http://localhost/api/room/status", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function uniqueId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

// The route logs `approval.token_claim_mismatch` via a fire-and-forget
// `captureError(...).catch(() => {})` (never awaited — a security-log write
// must never add latency to, or be able to fail, the actual 403 response).
// That means the DB write can still be in flight the instant `await POST()`
// resolves, so poll briefly instead of reading immediately.
async function waitForOperationalError(meetingId: string, event: string, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const [row] = await db
      .select()
      .from(operationalError)
      .where(and(eq(operationalError.event, event), eq(operationalError.meetingId, meetingId)))
      .limit(1);
    if (row) return row;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return undefined;
}

test("status route: rejects when meetingId/participantId are missing", async () => {
  const res = await POST(postRequest({}));
  assert.equal(res.status, 400);
});

test("status route: reports 'rejected' for a rejected participantId", async () => {
  const meetingId = uniqueId("meet-rejected");
  const room = createEmptyRoom("group-1");
  room.rejectedParticipants.add("cust-1");
  rooms.set(meetingId, room);

  try {
    const res = await POST(postRequest({ meetingId, participantId: "cust-1" }));
    const data = await res.json();
    assert.equal(data.status, "rejected");
  } finally {
    rooms.delete(meetingId);
  }
});

test("status route: a guest (no session) polling with the correct participantId claims the approved token exactly once", async () => {
  const meetingId = uniqueId("meet-approved");
  const room = createEmptyRoom("group-1");
  room.participants.set("cust-1", {
    rtkId: "rtk-1",
    participantName: "Guest One",
    role: "student",
  });
  room.approvedTokens.set("cust-1", {
    token: "rtk-token-abc",
    role: "student",
    groupId: "group-1",
    // No userId bound: this is a guest approval.
  });
  rooms.set(meetingId, room);

  try {
    const res = await POST(postRequest({ meetingId, participantId: "cust-1" }));
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.status, "approved");
    assert.equal(data.token, "rtk-token-abc");
    assert.ok(data.participantToken, "must mint a participant token for in-meeting reads");

    // Consumed: polling again with the same participantId must not still
    // return "approved" (the token map entry is deleted on first claim).
    const second = await POST(postRequest({ meetingId, participantId: "cust-1" }));
    const secondData = await second.json();
    assert.notEqual(secondData.status, "approved");
  } finally {
    rooms.delete(meetingId);
  }
});

test("status route: a signed-in-bound approval (userId set) is rejected for a sessionless requester and logs the mismatch", async () => {
  const meetingId = uniqueId("meet-bound");
  const room = createEmptyRoom("group-1");
  room.participants.set("cust-2", {
    rtkId: "rtk-2",
    participantName: "Some Member",
    role: "student",
  });
  room.approvedTokens.set("cust-2", {
    token: "rtk-token-xyz",
    role: "student",
    groupId: "group-1",
    userId: "victim-user-1",
  });
  rooms.set(meetingId, room);

  try {
    const res = await POST(postRequest({ meetingId, participantId: "cust-2" }));
    assert.equal(res.status, 403, "a sessionless requester must not claim a userId-bound approval");
    const data = await res.json();
    assert.ok(data.error);

    // The approval must NOT have been consumed by the rejected attempt.
    assert.equal(room.approvedTokens.has("cust-2"), true);

    const row = await waitForOperationalError(meetingId, "approval.token_claim_mismatch");
    assert.ok(row, "the theft attempt must be logged via captureError");
    assert.equal(row?.severity, "warning");
    assert.equal(row?.meetingId, meetingId);
  } finally {
    rooms.delete(meetingId);
  }
});

test("status route: an unknown participantId does not leak another participant's approval (waiting_for_host, not approved)", async () => {
  const meetingId = uniqueId("meet-unknown");
  const room = createEmptyRoom("group-1");
  room.approvedTokens.set("cust-real", {
    token: "rtk-token-real",
    role: "student",
    groupId: "group-1",
  });
  rooms.set(meetingId, room);

  try {
    const res = await POST(postRequest({ meetingId, participantId: "attacker-guessed-id" }));
    const data = await res.json();
    assert.notEqual(data.status, "approved");
    assert.equal(data.token, undefined);
  } finally {
    rooms.delete(meetingId);
  }
});
