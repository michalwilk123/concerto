import { test } from "bun:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { audio as audioTable, group, meeting, user } from "@/db/schema";
import { deleteObjects, listObjects, objectExists, putObject } from "@/lib/s3-client";
import { deleteAudio, getAudioById, getAudioPlaybackUrl, listGroupAudio } from "./audio-service";

function uniqueId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

async function createGroup(groupId: string) {
  await db
    .insert(group)
    .values({ id: groupId, name: `Test group ${groupId}` })
    .onConflictDoNothing();
}

async function createMeeting(meetingId: string, groupId: string, name = "Test meeting") {
  await db.insert(meeting).values({ id: meetingId, name, groupId }).onConflictDoNothing();
}

async function createUser(userId: string, name = "Test user") {
  await db
    .insert(user)
    .values({ id: userId, name, email: `${userId}@example.test` })
    .onConflictDoNothing();
}

async function cleanup(groupId: string) {
  const prefix = `audio-recordings/${groupId}/`;
  const objects = await listObjects(prefix);
  if (objects.length > 0) await deleteObjects(objects.map((o) => o.key));
  // audio rows cascade via the group FK
  await db.delete(group).where(eq(group.id, groupId));
}

function audioKey(groupId: string, meetingId: string, audioId: string): string {
  return `audio-recordings/${groupId}/${meetingId}/${audioId}.webm`;
}

async function seedAudio(params: {
  groupId: string;
  meetingId: string;
  startedById?: string | null;
  status?: string;
  partial?: boolean;
  r2Key?: string | null;
  fileSize?: number | null;
  createdAt?: Date;
}): Promise<string> {
  const id = uniqueId("aud");
  await db.insert(audioTable).values({
    id,
    groupId: params.groupId,
    meetingId: params.meetingId,
    name: `Recording ${id}`,
    startedById: params.startedById ?? null,
    startedAt: params.createdAt ?? new Date(),
    status: params.status ?? "ready",
    partial: params.partial ?? false,
    r2Key: params.r2Key,
    fileSize: params.fileSize ?? null,
    mimeType: "audio/webm;codecs=opus",
    createdAt: params.createdAt,
  });
  return id;
}

// ─── listGroupAudio ─────────────────────────────────────────────────────────

test("listGroupAudio: returns rows newest first, joined with meeting + starter names", async () => {
  const groupId = uniqueId("aud-list");
  const meetingId = uniqueId("meet");
  const userId = uniqueId("usr");
  await createGroup(groupId);
  await createMeeting(meetingId, groupId, "Rehearsal");
  await createUser(userId, "Maria Rossi");

  try {
    const olderId = await seedAudio({
      groupId,
      meetingId,
      startedById: userId,
      createdAt: new Date("2026-01-01T10:00:00Z"),
    });
    const newerId = await seedAudio({
      groupId,
      meetingId,
      startedById: userId,
      createdAt: new Date("2026-01-02T10:00:00Z"),
    });

    const rows = await listGroupAudio(groupId);
    const ids = rows.map((r) => r.id);

    assert.ok(ids.indexOf(newerId) < ids.indexOf(olderId), "newest recording should come first");

    const newerRow = rows.find((r) => r.id === newerId);
    assert.ok(newerRow);
    assert.equal(newerRow.meetingName, "Rehearsal");
    assert.equal(newerRow.startedByName, "Maria Rossi");
    assert.equal(newerRow.groupId, groupId);
    assert.equal(newerRow.meetingId, meetingId);
  } finally {
    await cleanup(groupId);
  }
});

test("listGroupAudio: only returns rows for the requested group", async () => {
  const groupA = uniqueId("aud-a");
  const groupB = uniqueId("aud-b");
  const meetingA = uniqueId("meet-a");
  const meetingB = uniqueId("meet-b");
  await createGroup(groupA);
  await createGroup(groupB);
  await createMeeting(meetingA, groupA);
  await createMeeting(meetingB, groupB);

  try {
    const idA = await seedAudio({ groupId: groupA, meetingId: meetingA });
    await seedAudio({ groupId: groupB, meetingId: meetingB });

    const rows = await listGroupAudio(groupA);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, idA);
  } finally {
    await cleanup(groupA);
    await cleanup(groupB);
  }
});

// ─── getAudioPlaybackUrl ────────────────────────────────────────────────────

test("getAudioPlaybackUrl: returns null when the row has no r2Key yet", async () => {
  const groupId = uniqueId("aud-nourl");
  const meetingId = uniqueId("meet");
  await createGroup(groupId);
  await createMeeting(meetingId, groupId);

  try {
    const id = await seedAudio({ groupId, meetingId, status: "recording", r2Key: null });
    const row = await getAudioById(id);
    assert.ok(row);

    const result = await getAudioPlaybackUrl(row);
    assert.equal(result, null);
  } finally {
    await cleanup(groupId);
  }
});

test("getAudioPlaybackUrl: returns a presigned URL when r2Key is set", async () => {
  const groupId = uniqueId("aud-url");
  const meetingId = uniqueId("meet");
  await createGroup(groupId);
  await createMeeting(meetingId, groupId);

  try {
    const id = await seedAudio({ groupId, meetingId, status: "ready" });
    const key = audioKey(groupId, meetingId, id);
    await db.update(audioTable).set({ r2Key: key }).where(eq(audioTable.id, id));

    const row = await getAudioById(id);
    assert.ok(row);

    const before = Date.now();
    const result = await getAudioPlaybackUrl(row);
    assert.ok(result);
    assert.ok(result.url.length > 0);
    assert.ok(result.expiresAt instanceof Date);
    // Playback TTL must be long enough to cover a full clip plus seeking
    // around during review (up to ~2h) — see PLAYBACK_URL_TTL_SECONDS.
    assert.ok(
      result.expiresAt.getTime() - before >= 3 * 60 * 60 * 1000,
      "playback URL should be valid for at least 3 hours",
    );

    const withDownload = await getAudioPlaybackUrl(row, { download: true });
    assert.ok(withDownload);
    assert.notEqual(
      withDownload.url,
      result.url,
      "download URL should carry a different signed query string",
    );
    // Download URLs are a single one-shot fetch, so they keep the short TTL —
    // well under the playback TTL above.
    assert.ok(
      withDownload.expiresAt.getTime() - before < 15 * 60 * 1000,
      "download URL should expire much sooner than the playback URL",
    );
  } finally {
    await cleanup(groupId);
  }
});

// ─── deleteAudio ────────────────────────────────────────────────────────────

test("deleteAudio: deletes the R2 object then the row", async () => {
  const groupId = uniqueId("aud-del");
  const meetingId = uniqueId("meet");
  await createGroup(groupId);
  await createMeeting(meetingId, groupId);

  try {
    const id = await seedAudio({ groupId, meetingId, status: "ready" });
    const key = audioKey(groupId, meetingId, id);
    await putObject(key, Buffer.from("fake webm bytes"), "audio/webm");
    await db.update(audioTable).set({ r2Key: key, fileSize: 15 }).where(eq(audioTable.id, id));

    const row = await getAudioById(id);
    assert.ok(row);

    await deleteAudio(row);

    assert.equal(await objectExists(key), false, "R2 object should be gone");
    const [deletedRow] = await db.select().from(audioTable).where(eq(audioTable.id, id)).limit(1);
    assert.equal(deletedRow, undefined, "DB row should be gone");
  } finally {
    await cleanup(groupId);
  }
});

test("deleteAudio: tolerates a row whose R2 object is already missing", async () => {
  const groupId = uniqueId("aud-del-miss");
  const meetingId = uniqueId("meet");
  await createGroup(groupId);
  await createMeeting(meetingId, groupId);

  try {
    const id = await seedAudio({ groupId, meetingId, status: "ready" });
    const key = audioKey(groupId, meetingId, id);
    await db.update(audioTable).set({ r2Key: key }).where(eq(audioTable.id, id));

    const row = await getAudioById(id);
    assert.ok(row);

    // No object was ever uploaded to `key` — delete should not throw.
    await deleteAudio(row);

    const [deletedRow] = await db.select().from(audioTable).where(eq(audioTable.id, id)).limit(1);
    assert.equal(deletedRow, undefined);
  } finally {
    await cleanup(groupId);
  }
});

test("deleteAudio: a non-404 R2 failure aborts and leaves the row intact", async () => {
  const groupId = uniqueId("aud-del-fail");
  const meetingId = uniqueId("meet");
  await createGroup(groupId);
  await createMeeting(meetingId, groupId);

  try {
    // An overlong key is rejected by R2 as InvalidObjectName (400), a
    // deterministic non-404 failure distinct from "object already gone".
    const invalidKey = "x".repeat(2000);
    const id = await seedAudio({ groupId, meetingId, status: "ready", r2Key: invalidKey });
    const row = await getAudioById(id);
    assert.ok(row);

    await assert.rejects(() => deleteAudio(row));

    const [survivingRow] = await db.select().from(audioTable).where(eq(audioTable.id, id)).limit(1);
    assert.ok(survivingRow, "row should survive a transient/non-404 R2 delete failure");
  } finally {
    await cleanup(groupId);
  }
});

test("deleteAudio: deletes a row with no r2Key (never uploaded) without touching S3", async () => {
  const groupId = uniqueId("aud-del-norkey");
  const meetingId = uniqueId("meet");
  await createGroup(groupId);
  await createMeeting(meetingId, groupId);

  try {
    const id = await seedAudio({ groupId, meetingId, status: "failed", r2Key: null });
    const row = await getAudioById(id);
    assert.ok(row);

    await deleteAudio(row);

    const [deletedRow] = await db.select().from(audioTable).where(eq(audioTable.id, id)).limit(1);
    assert.equal(deletedRow, undefined);
  } finally {
    await cleanup(groupId);
  }
});
