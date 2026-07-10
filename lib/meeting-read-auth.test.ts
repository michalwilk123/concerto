import { test } from "bun:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { db } from "@/db";
import { group, meeting } from "@/db/schema";
import { authorizeMeetingRead } from "./meeting-read-auth";
import { createParticipantToken } from "./participant-token.mjs";
import { createEmptyRoom, rooms } from "./room-store";

function uniqueId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

async function createGroup(groupId: string) {
  await db
    .insert(group)
    .values({ id: groupId, name: `Test group ${groupId}` })
    .onConflictDoNothing();
}

async function createMeeting(meetingId: string, groupId: string, opts?: { accessPolicy?: string }) {
  await db
    .insert(meeting)
    .values({
      id: meetingId,
      name: "Test meeting",
      groupId,
      accessPolicy: opts?.accessPolicy ?? "link",
    })
    .onConflictDoNothing();
}

async function cleanup(groupId: string) {
  // meeting cascades via the group FK
  await db.delete(group).where(eq(group.id, groupId));
}

function requestWithToken(url: string, token?: string): NextRequest {
  const headers = new Headers();
  if (token) headers.set("x-participant-token", token);
  return new NextRequest(url, { headers });
}

// These tests exercise the guest path only (no session cookie present, and
// the test process never signs in a real better-auth session), matching how
// `getSessionOrNull()` naturally behaves for an unauthenticated request —
// same real-DB style as lib/services/audio-service.test.ts, no db mocking.

test("authorizeMeetingRead: guest with a valid, meeting-scoped token is accepted when live in the room", async () => {
  const groupId = uniqueId("mra-ok");
  const meetingId = uniqueId("meet");
  await createGroup(groupId);
  await createMeeting(meetingId, groupId);

  // Fake "the guest is currently a live participant" via room-store's real
  // API — same shape createRealtimeKitParticipant (lib/api-helpers.ts)
  // produces on an actual join.
  const room = createEmptyRoom(groupId);
  room.participants.set("cust-1", {
    rtkId: "rtk-1",
    participantName: "Guest One",
    role: "student",
  });
  rooms.set(meetingId, room);

  try {
    const token = createParticipantToken({
      meetingId,
      participantId: "cust-1",
      participantName: "Guest One",
      role: "student",
      isGuest: true,
    });

    const result = await authorizeMeetingRead(
      requestWithToken(`http://localhost/api/room/recording/list?meetingId=${meetingId}`, token),
      meetingId,
    );

    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.viewer.isGuest, true);
      assert.equal(result.viewer.participantName, "Guest One");
    }
  } finally {
    rooms.delete(meetingId);
    await cleanup(groupId);
  }
});

test("authorizeMeetingRead: guest with a valid token is rejected once the room no longer exists (meeting over / server restarted)", async () => {
  const groupId = uniqueId("mra-noroom");
  const meetingId = uniqueId("meet");
  await createGroup(groupId);
  await createMeeting(meetingId, groupId);

  try {
    const token = createParticipantToken({
      meetingId,
      participantId: "cust-1",
      participantName: "Guest One",
      role: "student",
      isGuest: true,
    });

    const result = await authorizeMeetingRead(
      requestWithToken(`http://localhost/api/room/recording/list?meetingId=${meetingId}`, token),
      meetingId,
    );

    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error.status, 403);
    }
  } finally {
    await cleanup(groupId);
  }
});

test("authorizeMeetingRead: guest with a valid token is rejected once no longer a live participant (left/kicked)", async () => {
  const groupId = uniqueId("mra-gone");
  const meetingId = uniqueId("meet");
  await createGroup(groupId);
  await createMeeting(meetingId, groupId);

  // Room exists (meeting still running), but this guest's entry was removed
  // — mirrors MeetingRoomService.kickParticipant / handleParticipantLeft
  // deleting the room.participants entry on kick/leave.
  const room = createEmptyRoom(groupId);
  rooms.set(meetingId, room);

  try {
    const token = createParticipantToken({
      meetingId,
      participantId: "cust-1",
      participantName: "Guest One",
      role: "student",
      isGuest: true,
    });

    const result = await authorizeMeetingRead(
      requestWithToken(`http://localhost/api/room/recording/list?meetingId=${meetingId}`, token),
      meetingId,
    );

    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error.status, 403);
    }
  } finally {
    rooms.delete(meetingId);
    await cleanup(groupId);
  }
});

test("authorizeMeetingRead: guest with no token is rejected (401)", async () => {
  const groupId = uniqueId("mra-notoken");
  const meetingId = uniqueId("meet");
  await createGroup(groupId);
  await createMeeting(meetingId, groupId);

  try {
    const result = await authorizeMeetingRead(
      requestWithToken(`http://localhost/api/room/recording/list?meetingId=${meetingId}`),
      meetingId,
    );

    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error.status, 401);
    }
  } finally {
    await cleanup(groupId);
  }
});

test("authorizeMeetingRead: guest token scoped to a different meeting is rejected (403)", async () => {
  const groupId = uniqueId("mra-mismatch");
  const meetingId = uniqueId("meet");
  const otherMeetingId = uniqueId("meet-other");
  await createGroup(groupId);
  await createMeeting(meetingId, groupId);

  try {
    const token = createParticipantToken({
      meetingId: otherMeetingId,
      participantId: "cust-2",
      participantName: "Guest Two",
      role: "student",
      isGuest: true,
    });

    const result = await authorizeMeetingRead(
      requestWithToken(`http://localhost/api/room/recording/list?meetingId=${meetingId}`, token),
      meetingId,
    );

    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error.status, 403);
    }
  } finally {
    await cleanup(groupId);
  }
});

test("authorizeMeetingRead: guest with a tampered token is rejected (403)", async () => {
  const groupId = uniqueId("mra-tamper");
  const meetingId = uniqueId("meet");
  await createGroup(groupId);
  await createMeeting(meetingId, groupId);

  try {
    const token = createParticipantToken({
      meetingId,
      participantId: "cust-3",
      participantName: "Guest Three",
      role: "student",
      isGuest: true,
    });
    const forged = `${token.split(".")[0]}.${"A".repeat(43)}`;

    const result = await authorizeMeetingRead(
      requestWithToken(`http://localhost/api/room/recording/list?meetingId=${meetingId}`, forged),
      meetingId,
    );

    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error.status, 403);
    }
  } finally {
    await cleanup(groupId);
  }
});

test("authorizeMeetingRead: unknown meetingId is a 404 regardless of token", async () => {
  const meetingId = uniqueId("meet-missing");

  const result = await authorizeMeetingRead(
    requestWithToken(`http://localhost/api/room/recording/list?meetingId=${meetingId}`),
    meetingId,
  );

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error.status, 404);
  }
});
