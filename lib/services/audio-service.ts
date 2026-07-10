import { desc, eq } from "drizzle-orm";
import { db } from "@/db";
import { audio as audioTable, meeting, user } from "@/db/schema";
import { deleteObject, getPresignedGetUrl } from "@/lib/s3-client";
import type { AudioWithNames } from "@/types/audio";

export type AudioRow = typeof audioTable.$inferSelect;

function toAudioWithNames(row: {
  id: string;
  groupId: string;
  meetingId: string;
  name: string;
  startedById: string | null;
  startedAt: Date;
  endedAt: Date | null;
  finalizedAt: Date | null;
  durationSec: number | null;
  fileSize: number | null;
  r2Key: string | null;
  mimeType: string | null;
  status: string;
  partial: boolean;
  failureReason: string | null;
  uploadId: string | null;
  recorderSessionId: string | null;
  createdAt: Date;
  updatedAt: Date;
  meetingName: string | null;
  startedByName: string | null;
}): AudioWithNames {
  return {
    id: row.id,
    groupId: row.groupId,
    meetingId: row.meetingId,
    name: row.name,
    startedById: row.startedById,
    startedAt: row.startedAt.toISOString(),
    endedAt: row.endedAt ? row.endedAt.toISOString() : null,
    finalizedAt: row.finalizedAt ? row.finalizedAt.toISOString() : null,
    durationSec: row.durationSec,
    fileSize: row.fileSize,
    r2Key: row.r2Key,
    mimeType: row.mimeType,
    status: row.status,
    partial: row.partial,
    failureReason: row.failureReason,
    uploadId: row.uploadId,
    recorderSessionId: row.recorderSessionId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    meetingName: row.meetingName,
    startedByName: row.startedByName,
  };
}

export async function listGroupAudio(groupId: string): Promise<AudioWithNames[]> {
  const rows = await db
    .select({
      id: audioTable.id,
      groupId: audioTable.groupId,
      meetingId: audioTable.meetingId,
      name: audioTable.name,
      startedById: audioTable.startedById,
      startedAt: audioTable.startedAt,
      endedAt: audioTable.endedAt,
      finalizedAt: audioTable.finalizedAt,
      durationSec: audioTable.durationSec,
      fileSize: audioTable.fileSize,
      r2Key: audioTable.r2Key,
      mimeType: audioTable.mimeType,
      status: audioTable.status,
      partial: audioTable.partial,
      failureReason: audioTable.failureReason,
      uploadId: audioTable.uploadId,
      recorderSessionId: audioTable.recorderSessionId,
      createdAt: audioTable.createdAt,
      updatedAt: audioTable.updatedAt,
      meetingName: meeting.name,
      startedByName: user.name,
    })
    .from(audioTable)
    .leftJoin(meeting, eq(audioTable.meetingId, meeting.id))
    .leftJoin(user, eq(audioTable.startedById, user.id))
    .where(eq(audioTable.groupId, groupId))
    .orderBy(desc(audioTable.createdAt));

  return rows.map(toAudioWithNames);
}

export async function getAudioById(id: string): Promise<AudioRow | null> {
  const [row] = await db.select().from(audioTable).where(eq(audioTable.id, id)).limit(1);
  return row ?? null;
}

export interface MeetingAudioSummary {
  id: string;
  name: string;
  startedByName: string | null;
  startedAt: string;
  durationSec: number | null;
  fileSize: number | null;
  status: string;
  partial: boolean;
}

// This meeting's recordings, newest first, for the in-meeting clips panel.
// Deliberately narrower than AudioWithNames — never exposes r2Key/uploadId/
// recorderSessionId/etc to in-meeting viewers (including guests).
export async function listMeetingAudio(meetingId: string): Promise<MeetingAudioSummary[]> {
  const rows = await db
    .select({
      id: audioTable.id,
      name: audioTable.name,
      startedByName: user.name,
      startedAt: audioTable.startedAt,
      durationSec: audioTable.durationSec,
      fileSize: audioTable.fileSize,
      status: audioTable.status,
      partial: audioTable.partial,
    })
    .from(audioTable)
    .leftJoin(user, eq(audioTable.startedById, user.id))
    .where(eq(audioTable.meetingId, meetingId))
    .orderBy(desc(audioTable.createdAt));

  return rows.map((row) => ({
    ...row,
    startedAt: row.startedAt.toISOString(),
  }));
}

function extensionForMimeType(mimeType: string | null): string {
  if (mimeType?.includes("webm")) return "webm";
  if (mimeType?.includes("ogg")) return "ogg";
  if (mimeType?.includes("mp4")) return "m4a";
  return "webm";
}

// Playback clips run up to ~2h; a short-lived URL would expire mid-seek once
// the initial GET's range requests outlive it. 3h covers any clip plus
// pause/review time while still expiring. Downloads are a single one-shot
// fetch, so they keep the short TTL.
const PLAYBACK_URL_TTL_SECONDS = 10800;
const DOWNLOAD_URL_TTL_SECONDS = 600;

// Presigned R2 GET URL for playback/download. Returns null when the row has
// no object yet (still recording/processing) — callers should surface a 409.
export async function getAudioPlaybackUrl(
  row: AudioRow,
  opts?: { download?: boolean },
): Promise<{ url: string; expiresAt: Date } | null> {
  if (!row.r2Key) return null;

  const expiresInSeconds = opts?.download ? DOWNLOAD_URL_TTL_SECONDS : PLAYBACK_URL_TTL_SECONDS;
  const url = await getPresignedGetUrl(row.r2Key, {
    expiresInSeconds,
    downloadFileName: opts?.download
      ? `${row.name}.${extensionForMimeType(row.mimeType)}`
      : undefined,
  });

  return { url, expiresAt: new Date(Date.now() + expiresInSeconds * 1000) };
}

// Mirrors headObject's R2-NotFound detection in lib/s3-client.ts: a genuine
// "already gone" response can surface either as the SDK's typed NotFound
// error or (R2 quirk) as a generic error carrying a 404 status.
function isNotFoundError(err: unknown): boolean {
  if (
    err &&
    typeof err === "object" &&
    "name" in err &&
    (err as { name: string }).name === "NotFound"
  ) {
    return true;
  }
  if (err && typeof err === "object" && "$metadata" in err) {
    const meta = (err as { $metadata: { httpStatusCode?: number } }).$metadata;
    if (meta.httpStatusCode === 404) return true;
  }
  return false;
}

// Deletes the R2 object first, then the row — mirrors deleteFileById in
// file-service.ts so we never orphan a DB row pointing at bytes we've
// already removed. Only a not-found-style failure is tolerated (the object
// was already gone); any other error (transient R2 failure, permissions,
// etc.) aborts so the row survives and the delete can be retried instead of
// silently orphaning the R2 object.
export async function deleteAudio(row: AudioRow): Promise<void> {
  if (row.r2Key) {
    try {
      await deleteObject(row.r2Key);
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
    }
  }
  await db.delete(audioTable).where(eq(audioTable.id, row.id));
}
