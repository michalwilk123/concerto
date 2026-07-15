import { test } from "bun:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import postgres from "postgres";
import { db } from "@/db";
import { audio as audioTable, group, meeting } from "@/db/schema";
import type { FfmpegRunner, ObservabilitySink } from "./recording-service";
import {
  AlreadyRecordingError,
  classifyActiveRecording,
  generateRecordingName,
  isOrphanStagingDir,
  isStuckProcessing,
  RecordingService,
} from "./recording-service";

function uniqueId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

// ─── Pure state-machine unit tests (no DB/fs/ffmpeg — the core "test the
// state machine, not ffmpeg itself" ask) ────────────────────────────────────

test("generateRecordingName: uses a compact fixed-width date and time", () => {
  const startedAt = new Date("2026-07-09T14:30:00.000Z");
  const name = generateRecordingName("Rehearsal", startedAt, "UTC");
  assert.equal(name, "Rehearsal09/07-14:30");
});

test("generateRecordingName: cuts long meeting names without an ellipsis", () => {
  const startedAt = new Date("2026-07-15T07:54:00.000Z");
  const name = generateRecordingName("sPOTKANIE's meeting", startedAt, "UTC");

  assert.equal(name, "sPOTKANIE'15/07-07:54");
  assert.equal(name.includes("…"), false);
  assert.equal(/\s/.test(name), false);
  assert.equal([...name].length, 21);
});

test("generateRecordingName: keeps short meeting names without padding", () => {
  const startedAt = new Date("2026-07-15T07:54:00.000Z");
  const name = generateRecordingName("X Y", startedAt, "UTC");

  assert.equal(name, "XY15/07-07:54");
  assert.equal(/\s/.test(name), false);
  assert.ok([...name].length <= 21);
});

test("generateRecordingName: falls back to UTC for a null/invalid timezone", () => {
  const startedAt = new Date("2026-07-09T14:30:00.000Z");
  assert.equal(
    generateRecordingName("X", startedAt, null),
    generateRecordingName("X", startedAt, "UTC"),
  );
  assert.equal(
    generateRecordingName("X", startedAt, "Not/AZone"),
    generateRecordingName("X", startedAt, "UTC"),
  );
});

test("generateRecordingName: honors a real IANA zone (offset applied)", () => {
  const startedAt = new Date("2026-07-09T23:30:00.000Z"); // 23:30 UTC
  // Europe/Warsaw is UTC+2 in July -> 01:30 the next day
  const name = generateRecordingName("Rehearsal", startedAt, "Europe/Warsaw");
  assert.equal(name, "Rehearsal10/07-01:30");
});

test("classifyActiveRecording: none when staging is fresh and under all thresholds", () => {
  const now = new Date("2026-07-09T12:00:00Z");
  const action = classifyActiveRecording({
    now,
    startedAt: new Date("2026-07-09T11:50:00Z"),
    stagingExists: true,
    stagingMtime: new Date(now.getTime() - 5_000),
  });
  assert.deepEqual(action, { type: "none" });
});

test("classifyActiveRecording: max-duration cap fires at 2h regardless of staging freshness", () => {
  const now = new Date("2026-07-09T14:00:01Z");
  const action = classifyActiveRecording({
    now,
    startedAt: new Date("2026-07-09T12:00:00Z"), // exactly 2h + 1s old
    stagingExists: true,
    stagingMtime: new Date(now.getTime() - 1_000), // cadence is fine
  });
  assert.deepEqual(action, { type: "stop", partial: false, failureReason: "max-duration" });
});

test("classifyActiveRecording: no-data stop when no staging dir after the grace period", () => {
  const now = new Date("2026-07-09T12:02:00Z");
  const action = classifyActiveRecording({
    now,
    startedAt: new Date("2026-07-09T12:00:00Z"), // 120s old, grace is 90s
    stagingExists: false,
    stagingMtime: null,
  });
  assert.deepEqual(action, { type: "stop", partial: true, failureReason: "no-data" });
});

test("classifyActiveRecording: no action while still inside the no-data grace period", () => {
  const now = new Date("2026-07-09T12:00:30Z");
  const action = classifyActiveRecording({
    now,
    startedAt: new Date("2026-07-09T12:00:00Z"), // 30s old
    stagingExists: false,
    stagingMtime: null,
  });
  assert.deepEqual(action, { type: "none" });
});

test("classifyActiveRecording: recorder-death stop when staged file mtime is stale", () => {
  const now = new Date("2026-07-09T12:01:00Z");
  const action = classifyActiveRecording({
    now,
    startedAt: new Date("2026-07-09T12:00:00Z"),
    stagingExists: true,
    stagingMtime: new Date(now.getTime() - 21_000), // > 20s threshold (chunks arrive every ~5s)
  });
  assert.deepEqual(action, { type: "stop", partial: true, failureReason: "recorder-death" });
});

test("isStuckProcessing: true past 10 minutes with no finalize lock held", () => {
  const now = new Date("2026-07-09T12:11:00Z");
  assert.equal(
    isStuckProcessing({ now, updatedAt: new Date("2026-07-09T12:00:00Z"), hasFinalizeLock: false }),
    true,
  );
});

test("isStuckProcessing: false when a finalize lock is already held (in progress, not stuck)", () => {
  const now = new Date("2026-07-09T12:11:00Z");
  assert.equal(
    isStuckProcessing({ now, updatedAt: new Date("2026-07-09T12:00:00Z"), hasFinalizeLock: true }),
    false,
  );
});

test("isStuckProcessing: false under the 10 minute threshold", () => {
  const now = new Date("2026-07-09T12:05:00Z");
  assert.equal(
    isStuckProcessing({ now, updatedAt: new Date("2026-07-09T12:00:00Z"), hasFinalizeLock: false }),
    false,
  );
});

test("isOrphanStagingDir: true only past 1h and only for a non-active row", () => {
  const now = new Date("2026-07-09T13:01:00Z");
  const old = new Date("2026-07-09T12:00:00Z");
  assert.equal(isOrphanStagingDir({ now, dirMtime: old, isActiveRow: false }), true);
  assert.equal(
    isOrphanStagingDir({ now, dirMtime: old, isActiveRow: true }),
    false,
    "active row never orphaned",
  );
  assert.equal(
    isOrphanStagingDir({ now, dirMtime: new Date("2026-07-09T12:30:00Z"), isActiveRow: false }),
    false,
    "under 1h is not orphaned yet",
  );
});

// ─── Integration-style tests against the real dev DB (repo convention — see
// audio-service.test.ts). NOTE: these require DATABASE_URL to point at this
// project's dev postgres (docker compose, port 5433). In this sandbox that
// port is occupied by an unrelated project's container, so these tests will
// fail to connect here — they're written to the same fixture/cleanup
// convention as the rest of lib/services/*.test.ts and should pass once run
// against the correct dev DB. ────────────────────────────────────────────────

async function createGroup(groupId: string) {
  await db
    .insert(group)
    .values({ id: groupId, name: `Test group ${groupId}` })
    .onConflictDoNothing();
}

async function createMeeting(
  meetingId: string,
  groupId: string,
  scheduleTimezone: string | null = null,
) {
  await db
    .insert(meeting)
    .values({ id: meetingId, name: "Rehearsal", groupId, scheduleTimezone })
    .onConflictDoNothing();
}

async function cleanup(groupId: string) {
  await db.delete(group).where(eq(group.id, groupId));
}

/** Fake ffmpeg runner: no real subprocess, deterministic results for tests. */
function fakeFfmpeg(overrides: Partial<FfmpegRunner> = {}): FfmpegRunner {
  return {
    isAvailable: async () => true,
    remux: async (_input, output) => {
      await fs.writeFile(output, "remuxed webm bytes");
      return { ok: true, stderr: "" };
    },
    probeDuration: async () => 123,
    ...overrides,
  };
}

async function writeStagedUpload(stagingBase: string, audioId: string, content = "raw webm bytes") {
  const dir = path.join(stagingBase, audioId);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "upload"), content);
  return dir;
}

/** Spy observability sink — records every captureError call instead of hitting Postgres. */
function fakeObservability(): {
  sink: ObservabilitySink;
  events: Array<{ event: string; severity: string }>;
} {
  const events: Array<{ event: string; severity: string }> = [];
  const sink: ObservabilitySink = {
    captureError: async (params) => {
      events.push({ event: params.event, severity: params.severity });
      return null;
    },
    heartbeat: async () => {},
    markHeartbeatAttempt: async () => {},
  };
  return { sink, events };
}

// ─── pg_notify observation helper (finalize's "finalized" broadcast) ───────
// Same channel name as the private RECORDING_NOTIFY_CHANNEL constant in
// recording-service.ts ("chat_messages" — shared with the chat websocket,
// see that file's comment). Opens its own raw `postgres` LISTEN connection,
// mirroring server.mjs's `sql.listen(chatChannel, ...)` — this is the only
// way to observe a pg_notify payload from outside the process that emitted it.
async function waitForRecordingNotify(
  predicate: (payload: Record<string, unknown>) => boolean,
  trigger: () => Promise<void>,
  timeoutMs = 5000,
): Promise<Record<string, unknown>> {
  const sql = postgres(process.env.DATABASE_URL as string, { max: 1 });
  try {
    let resolveMatch: (payload: Record<string, unknown>) => void;
    const matched = new Promise<Record<string, unknown>>((resolve) => {
      resolveMatch = resolve;
    });
    await sql.listen("chat_messages", (raw: string) => {
      try {
        const payload = JSON.parse(raw) as Record<string, unknown>;
        if (predicate(payload)) resolveMatch(payload);
      } catch {
        // ignore non-JSON / unrelated notifications on this shared channel
      }
    });
    await trigger();
    return await Promise.race([
      matched,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("timed out waiting for pg_notify")), timeoutMs),
      ),
    ]);
  } finally {
    await sql.end({ timeout: 1 });
  }
}

test("startRecording + AlreadyRecordingError: second concurrent start on the same meeting is rejected", async () => {
  const groupId = uniqueId("rec-dup");
  const meetingId = uniqueId("meet");
  await createGroup(groupId);
  await createMeeting(meetingId, groupId);

  const stagingBase = await fs.mkdtemp(path.join(os.tmpdir(), "rec-test-"));
  const service = new RecordingService({ stagingBaseDir: stagingBase, ffmpeg: fakeFfmpeg() });

  try {
    const row = await service.startRecording({
      meetingId,
      groupId,
      startedById: null,
      startedByName: "Teacher A",
    });
    assert.equal(row.status, "recording");
    assert.ok(row.name.startsWith("Rehearsal — "));
    assert.ok(row.recorderSessionId && row.recorderSessionId.length > 0);

    await assert.rejects(
      () =>
        service.startRecording({
          meetingId,
          groupId,
          startedById: null,
          startedByName: "Teacher B",
        }),
      AlreadyRecordingError,
    );
  } finally {
    await cleanup(groupId);
    await fs.rm(stagingBase, { recursive: true, force: true });
  }
});

test("stopRecording: idempotent — a second stop is a benign no-op", async () => {
  const groupId = uniqueId("rec-stop");
  const meetingId = uniqueId("meet");
  await createGroup(groupId);
  await createMeeting(meetingId, groupId);

  const stagingBase = await fs.mkdtemp(path.join(os.tmpdir(), "rec-test-"));
  const service = new RecordingService({ stagingBaseDir: stagingBase, ffmpeg: fakeFfmpeg() });

  try {
    const row = await service.startRecording({
      meetingId,
      groupId,
      startedById: null,
      startedByName: "Teacher A",
    });

    const first = await service.stopRecording({ audioId: row.id });
    assert.equal(first.stopped, true);
    await first.finalizePromise;

    const second = await service.stopRecording({ audioId: row.id });
    assert.equal(second.stopped, false, "second stop must be a no-op, not an error");
  } finally {
    await cleanup(groupId);
    await fs.rm(stagingBase, { recursive: true, force: true });
  }
});

test("finalize: happy path remuxes, uploads, and marks the row ready", async () => {
  const groupId = uniqueId("rec-fin");
  const meetingId = uniqueId("meet");
  await createGroup(groupId);
  await createMeeting(meetingId, groupId);

  const stagingBase = await fs.mkdtemp(path.join(os.tmpdir(), "rec-test-"));
  let uploadedKey: string | null = null;
  const service = new RecordingService({
    stagingBaseDir: stagingBase,
    ffmpeg: fakeFfmpeg(),
    headObjectFn: async () => null, // nothing uploaded yet
    upload: async (key, filePath) => {
      uploadedKey = key;
      const stat = await fs.stat(filePath);
      return { size: stat.size };
    },
  });

  try {
    const row = await service.startRecording({
      meetingId,
      groupId,
      startedById: null,
      startedByName: "Teacher A",
    });
    await writeStagedUpload(stagingBase, row.id);

    const { finalizePromise } = await service.stopRecording({ audioId: row.id });
    await finalizePromise;

    const [final] = await db.select().from(audioTable).where(eq(audioTable.id, row.id)).limit(1);
    assert.equal(final.status, "ready");
    assert.equal(final.partial, false);
    assert.equal(final.durationSec, 123);
    assert.equal(uploadedKey, `audio-recordings/${groupId}/${meetingId}/${row.id}.webm`);
    assert.equal(final.r2Key, uploadedKey);

    // Staging dir should be cleaned up on success.
    await assert.rejects(() => fs.stat(path.join(stagingBase, row.id)));
  } finally {
    await cleanup(groupId);
    await fs.rm(stagingBase, { recursive: true, force: true });
  }
});

test("finalize: remux failure falls back to uploading the raw file as partial", async () => {
  const groupId = uniqueId("rec-fallback");
  const meetingId = uniqueId("meet");
  await createGroup(groupId);
  await createMeeting(meetingId, groupId);

  const stagingBase = await fs.mkdtemp(path.join(os.tmpdir(), "rec-test-"));
  const uploadedPaths: string[] = [];
  const service = new RecordingService({
    stagingBaseDir: stagingBase,
    ffmpeg: fakeFfmpeg({
      remux: async () => ({ ok: false, stderr: "moov atom missing" }),
      probeDuration: async () => 42,
    }),
    headObjectFn: async () => null,
    upload: async (_key, filePath) => {
      uploadedPaths.push(filePath);
      const stat = await fs.stat(filePath);
      return { size: stat.size };
    },
  });

  try {
    const row = await service.startRecording({
      meetingId,
      groupId,
      startedById: null,
      startedByName: "Teacher A",
    });
    const dir = await writeStagedUpload(stagingBase, row.id);

    const { finalizePromise } = await service.stopRecording({ audioId: row.id });
    await finalizePromise;

    const [final] = await db.select().from(audioTable).where(eq(audioTable.id, row.id)).limit(1);
    assert.equal(final.status, "ready");
    assert.equal(final.partial, true);
    assert.equal(final.failureReason, "remux-fallback");
    assert.equal(final.durationSec, 42);
    assert.equal(
      uploadedPaths[0],
      path.join(dir, "upload"),
      "must upload the raw staged file, not the (failed) remux output",
    );
  } finally {
    await cleanup(groupId);
    await fs.rm(stagingBase, { recursive: true, force: true });
  }
});

test("finalize: ffmpeg missing but raw is validated by ffprobe uploads it as ready+partial (ffmpeg-missing-raw)", async () => {
  const groupId = uniqueId("rec-ffmpeg-missing-ok");
  const meetingId = uniqueId("meet");
  await createGroup(groupId);
  await createMeeting(meetingId, groupId);

  const stagingBase = await fs.mkdtemp(path.join(os.tmpdir(), "rec-test-"));
  const uploadedPaths: string[] = [];
  const service = new RecordingService({
    stagingBaseDir: stagingBase,
    ffmpeg: fakeFfmpeg({
      isAvailable: async () => false,
      probeDuration: async () => 77,
    }),
    headObjectFn: async () => null,
    upload: async (_key, filePath) => {
      uploadedPaths.push(filePath);
      const stat = await fs.stat(filePath);
      return { size: stat.size };
    },
  });

  try {
    const row = await service.startRecording({
      meetingId,
      groupId,
      startedById: null,
      startedByName: "Teacher A",
    });
    const dir = await writeStagedUpload(stagingBase, row.id);

    const { finalizePromise } = await service.stopRecording({ audioId: row.id });
    await finalizePromise;

    const [final] = await db.select().from(audioTable).where(eq(audioTable.id, row.id)).limit(1);
    assert.equal(final.status, "ready", "ffmpeg missing must never discard a validated raw clip");
    assert.equal(final.partial, true);
    assert.equal(final.failureReason, "ffmpeg-missing-raw");
    assert.equal(final.durationSec, 77);
    assert.equal(uploadedPaths[0], path.join(dir, "upload"));
  } finally {
    await cleanup(groupId);
    await fs.rm(stagingBase, { recursive: true, force: true });
  }
});

test("finalize: ffmpeg missing and raw fails ffprobe validation marks the row failed, never exposed as ready", async () => {
  const groupId = uniqueId("rec-ffmpeg-missing-bad");
  const meetingId = uniqueId("meet");
  await createGroup(groupId);
  await createMeeting(meetingId, groupId);

  const stagingBase = await fs.mkdtemp(path.join(os.tmpdir(), "rec-test-"));
  let uploadCalled = false;
  const service = new RecordingService({
    stagingBaseDir: stagingBase,
    ffmpeg: fakeFfmpeg({
      isAvailable: async () => false,
      probeDuration: async () => null, // ffprobe can't read it either
    }),
    headObjectFn: async () => null,
    upload: async (_key, filePath) => {
      uploadCalled = true;
      return { size: (await fs.stat(filePath)).size };
    },
  });

  try {
    const row = await service.startRecording({
      meetingId,
      groupId,
      startedById: null,
      startedByName: "Teacher A",
    });
    await writeStagedUpload(stagingBase, row.id);

    const { finalizePromise } = await service.stopRecording({ audioId: row.id });
    await finalizePromise;

    const [final] = await db.select().from(audioTable).where(eq(audioTable.id, row.id)).limit(1);
    assert.equal(final.status, "failed", "unvalidated raw must never be exposed as ready");
    assert.equal(final.failureReason, "raw-unplayable");
    assert.equal(uploadCalled, false, "must not upload bytes we can't validate as playable");
  } finally {
    await cleanup(groupId);
    await fs.rm(stagingBase, { recursive: true, force: true });
  }
});

test("finalize: remux failure AND ffprobe validation failure marks the row failed, not ready", async () => {
  const groupId = uniqueId("rec-remux-unplayable");
  const meetingId = uniqueId("meet");
  await createGroup(groupId);
  await createMeeting(meetingId, groupId);

  const stagingBase = await fs.mkdtemp(path.join(os.tmpdir(), "rec-test-"));
  let uploadCalled = false;
  const service = new RecordingService({
    stagingBaseDir: stagingBase,
    ffmpeg: fakeFfmpeg({
      remux: async () => ({ ok: false, stderr: "moov atom missing" }),
      probeDuration: async () => null, // raw is also unplayable
    }),
    headObjectFn: async () => null,
    upload: async (_key, filePath) => {
      uploadCalled = true;
      return { size: (await fs.stat(filePath)).size };
    },
  });

  try {
    const row = await service.startRecording({
      meetingId,
      groupId,
      startedById: null,
      startedByName: "Teacher A",
    });
    await writeStagedUpload(stagingBase, row.id);

    const { finalizePromise } = await service.stopRecording({ audioId: row.id });
    await finalizePromise;

    const [final] = await db.select().from(audioTable).where(eq(audioTable.id, row.id)).limit(1);
    assert.equal(
      final.status,
      "failed",
      "remux failure + failed ffprobe must never be marked ready",
    );
    assert.equal(final.failureReason, "raw-unplayable");
    assert.equal(uploadCalled, false);
  } finally {
    await cleanup(groupId);
    await fs.rm(stagingBase, { recursive: true, force: true });
  }
});

test("finalize: happy path emits a finalized/ready pg_notify on the chat channel", async () => {
  const groupId = uniqueId("rec-fin-notify");
  const meetingId = uniqueId("meet");
  await createGroup(groupId);
  await createMeeting(meetingId, groupId);

  const stagingBase = await fs.mkdtemp(path.join(os.tmpdir(), "rec-test-"));
  const service = new RecordingService({
    stagingBaseDir: stagingBase,
    ffmpeg: fakeFfmpeg(),
    headObjectFn: async () => null,
    upload: async (_key, filePath) => ({ size: (await fs.stat(filePath)).size }),
  });

  try {
    const row = await service.startRecording({
      meetingId,
      groupId,
      startedById: null,
      startedByName: "Teacher A",
    });
    await writeStagedUpload(stagingBase, row.id);

    const payload = await waitForRecordingNotify(
      (p) => p.type === "recording_status" && p.state === "finalized" && p.audioId === row.id,
      async () => {
        const { finalizePromise } = await service.stopRecording({ audioId: row.id });
        await finalizePromise;
      },
    );
    assert.equal(payload.meetingId, meetingId);
    assert.equal(payload.status, "ready");
    assert.equal(payload.partial, false);
  } finally {
    await cleanup(groupId);
    await fs.rm(stagingBase, { recursive: true, force: true });
  }
});

test("finalize: no-data failure path emits a finalized/failed pg_notify on the chat channel", async () => {
  const groupId = uniqueId("rec-fin-notify-fail");
  const meetingId = uniqueId("meet");
  await createGroup(groupId);
  await createMeeting(meetingId, groupId);

  const stagingBase = await fs.mkdtemp(path.join(os.tmpdir(), "rec-test-"));
  const service = new RecordingService({
    stagingBaseDir: stagingBase,
    ffmpeg: fakeFfmpeg(),
    headObjectFn: async () => null,
  });

  try {
    const row = await service.startRecording({
      meetingId,
      groupId,
      startedById: null,
      startedByName: "Teacher A",
    });
    // No staging dir ever created for this audioId -> "no-data" failure.

    const payload = await waitForRecordingNotify(
      (p) => p.type === "recording_status" && p.state === "finalized" && p.audioId === row.id,
      async () => {
        const { finalizePromise } = await service.stopRecording({
          audioId: row.id,
          partial: true,
          failureReason: "no-data",
        });
        await finalizePromise;
      },
    );
    assert.equal(payload.meetingId, meetingId);
    assert.equal(payload.status, "failed");
    assert.equal(payload.partial, true);
  } finally {
    await cleanup(groupId);
    await fs.rm(stagingBase, { recursive: true, force: true });
  }
});

test("finalize: no staged data marks the row failed with reason no-data", async () => {
  const groupId = uniqueId("rec-nodata");
  const meetingId = uniqueId("meet");
  await createGroup(groupId);
  await createMeeting(meetingId, groupId);

  const stagingBase = await fs.mkdtemp(path.join(os.tmpdir(), "rec-test-"));
  const service = new RecordingService({
    stagingBaseDir: stagingBase,
    ffmpeg: fakeFfmpeg(),
    headObjectFn: async () => null,
  });

  try {
    const row = await service.startRecording({
      meetingId,
      groupId,
      startedById: null,
      startedByName: "Teacher A",
    });
    // No staging dir ever created for this audioId.

    const { finalizePromise } = await service.stopRecording({ audioId: row.id });
    await finalizePromise;

    const [final] = await db.select().from(audioTable).where(eq(audioTable.id, row.id)).limit(1);
    assert.equal(final.status, "failed");
    assert.equal(final.failureReason, "no-data");
  } finally {
    await cleanup(groupId);
    await fs.rm(stagingBase, { recursive: true, force: true });
  }
});

// ─── Ticket 14 review finding 10: terminal-state staging cleanup ───────────
// An R2 upload failure marks the row `failed` (never retried by the sweep —
// see `isStuckProcessing`, which only re-enters `processing` rows), so the
// staged bytes must be reclaimed right away instead of accumulating forever
// across repeated R2 outages.
test("finalize: R2 upload failure (upload-failed) removes the staging dir instead of leaking it", async () => {
  const groupId = uniqueId("rec-upload-fail-cleanup");
  const meetingId = uniqueId("meet");
  await createGroup(groupId);
  await createMeeting(meetingId, groupId);

  const stagingBase = await fs.mkdtemp(path.join(os.tmpdir(), "rec-test-"));
  const service = new RecordingService({
    stagingBaseDir: stagingBase,
    ffmpeg: fakeFfmpeg(),
    headObjectFn: async () => null,
    upload: async () => {
      throw new Error("simulated R2 outage");
    },
  });

  try {
    const row = await service.startRecording({
      meetingId,
      groupId,
      startedById: null,
      startedByName: "Teacher A",
    });
    const dir = await writeStagedUpload(stagingBase, row.id);

    const { finalizePromise } = await service.stopRecording({ audioId: row.id });
    await finalizePromise;

    const [final] = await db.select().from(audioTable).where(eq(audioTable.id, row.id)).limit(1);
    assert.equal(final.status, "failed");
    assert.equal(final.failureReason, "upload-failed");
    await assert.rejects(
      () => fs.stat(dir),
      "an upload failure is terminal and must not leak staged bytes on disk",
    );
  } finally {
    await cleanup(groupId);
    await fs.rm(stagingBase, { recursive: true, force: true });
  }
});

test("sweep: detects recorder death via stale staged-file mtime and stops the recording", async () => {
  const groupId = uniqueId("rec-sweep-death");
  const meetingId = uniqueId("meet");
  await createGroup(groupId);
  await createMeeting(meetingId, groupId);

  const stagingBase = await fs.mkdtemp(path.join(os.tmpdir(), "rec-test-"));
  const service = new RecordingService({ stagingBaseDir: stagingBase, ffmpeg: fakeFfmpeg() });

  try {
    const row = await service.startRecording({
      meetingId,
      groupId,
      startedById: null,
      startedByName: "Teacher A",
    });
    const dir = await writeStagedUpload(stagingBase, row.id);
    const staleTime = new Date(Date.now() - 60_000); // 60s old > 20s threshold
    await fs.utimes(path.join(dir, "upload"), staleTime, staleTime);

    await service.sweep();

    const [after] = await db.select().from(audioTable).where(eq(audioTable.id, row.id)).limit(1);
    assert.equal(after.status, "processing", "sweep's CAS to processing must be synchronous");
    assert.equal(after.partial, true);
    assert.equal(after.failureReason, "recorder-death");
  } finally {
    await cleanup(groupId);
    await fs.rm(stagingBase, { recursive: true, force: true });
  }
});

test("sweep: enforces the 2h cap even when the staging file is fresh", async () => {
  const groupId = uniqueId("rec-sweep-cap");
  const meetingId = uniqueId("meet");
  await createGroup(groupId);
  await createMeeting(meetingId, groupId);

  const stagingBase = await fs.mkdtemp(path.join(os.tmpdir(), "rec-test-"));
  const service = new RecordingService({ stagingBaseDir: stagingBase, ffmpeg: fakeFfmpeg() });

  try {
    const startedAt = new Date(Date.now() - (2 * 60 * 60 * 1000 + 5_000)); // 2h5s ago
    const [row] = await db
      .insert(audioTable)
      .values({
        id: uniqueId("aud"),
        groupId,
        meetingId,
        name: "Old recording",
        startedAt,
        status: "recording",
      })
      .returning();
    await writeStagedUpload(stagingBase, row.id);

    await service.sweep();

    const [after] = await db.select().from(audioTable).where(eq(audioTable.id, row.id)).limit(1);
    assert.equal(after.status, "processing");
    assert.equal(after.partial, false, "the 2h cap is a clean stop, never partial");
    assert.equal(after.failureReason, "max-duration");
  } finally {
    await cleanup(groupId);
    await fs.rm(stagingBase, { recursive: true, force: true });
  }
});

test("sweep: self-heals a staging dir left behind for an already-terminal row", async () => {
  const groupId = uniqueId("rec-sweep-prune-terminal");
  const meetingId = uniqueId("meet");
  await createGroup(groupId);
  await createMeeting(meetingId, groupId);

  const stagingBase = await fs.mkdtemp(path.join(os.tmpdir(), "rec-test-"));
  const service = new RecordingService({
    stagingBaseDir: stagingBase,
    ffmpeg: fakeFfmpeg(),
    headObjectFn: async () => null,
  });

  try {
    const row = await service.startRecording({
      meetingId,
      groupId,
      startedById: null,
      startedByName: "Teacher A",
    });
    // No staging dir ever written -> finalize takes the "no-data" path ->
    // terminal "failed" row, same as the dedicated no-data test above.
    const { finalizePromise } = await service.stopRecording({ audioId: row.id });
    await finalizePromise;

    const [beforePrune] = await db
      .select()
      .from(audioTable)
      .where(eq(audioTable.id, row.id))
      .limit(1);
    assert.equal(
      beforePrune.status,
      "failed",
      "row must already be terminal before the leftover dir reappears",
    );

    // Simulate a staging dir that reappeared/survived despite the row being
    // terminal — e.g. a transient cleanupStaging() failure at finalize time
    // (already captured as its own warning at the call site), or a crash
    // between markFailed and cleanupStaging. This is exactly the gap
    // `pruneTerminalStagingDirs` (called every sweep tick, not just at
    // startup) exists to self-heal.
    const dir = await writeStagedUpload(stagingBase, row.id, "leftover bytes");
    await fs.stat(dir); // sanity: the leftover dir really exists before sweep

    await service.sweep();

    await assert.rejects(
      () => fs.stat(dir),
      "the periodic sweep must prune staging left behind for an already-terminal row",
    );
  } finally {
    await cleanup(groupId);
    await fs.rm(stagingBase, { recursive: true, force: true });
  }
});

test("startupReconcile: recording rows with staging present are salvaged as partial; without staging, marked failed", async () => {
  const groupId = uniqueId("rec-boot");
  const meetingId = uniqueId("meet");
  await createGroup(groupId);
  await createMeeting(meetingId, groupId);

  const stagingBase = await fs.mkdtemp(path.join(os.tmpdir(), "rec-test-"));
  const service = new RecordingService({
    stagingBaseDir: stagingBase,
    ffmpeg: fakeFfmpeg(),
    headObjectFn: async () => null,
    upload: async (_key, filePath) => ({ size: (await fs.stat(filePath)).size }),
  });

  try {
    const [withStaging] = await db
      .insert(audioTable)
      .values({
        id: uniqueId("aud"),
        groupId,
        meetingId,
        name: "Salvageable",
        startedAt: new Date(),
        status: "recording",
      })
      .returning();
    await writeStagedUpload(stagingBase, withStaging.id);

    // Different meeting to avoid the one-active-per-meeting unique index.
    const meetingId2 = uniqueId("meet2");
    await createMeeting(meetingId2, groupId);
    const [withoutStaging] = await db
      .insert(audioTable)
      .values({
        id: uniqueId("aud"),
        groupId,
        meetingId: meetingId2,
        name: "Unsalvageable",
        startedAt: new Date(),
        status: "recording",
      })
      .returning();

    // startupReconcile's salvage path (like stopRecording) runs finalize
    // fire-and-forget — with these fake (instant) ffmpeg/upload deps it can
    // reach a terminal state before startupReconcile() itself even returns,
    // so asserting the intermediate "processing" status right after the call
    // is a race. Wait for the "finalized" pg_notify instead, then assert the
    // actual terminal outcome: ready + partial + the original failure reason
    // ("restart-loss") preserved through finalize.
    await waitForRecordingNotify(
      (p) =>
        p.type === "recording_status" && p.state === "finalized" && p.audioId === withStaging.id,
      () => service.startupReconcile(),
    );

    const [salvaged] = await db
      .select()
      .from(audioTable)
      .where(eq(audioTable.id, withStaging.id))
      .limit(1);
    assert.equal(salvaged.status, "ready");
    assert.equal(salvaged.partial, true);
    assert.equal(salvaged.failureReason, "restart-loss");

    const [failed] = await db
      .select()
      .from(audioTable)
      .where(eq(audioTable.id, withoutStaging.id))
      .limit(1);
    assert.equal(failed.status, "failed");
    assert.equal(failed.failureReason, "restart-loss");
  } finally {
    await cleanup(groupId);
    await fs.rm(stagingBase, { recursive: true, force: true });
  }
});

// ─── Finding 5 (server side): stop by explicit audioId must target ONLY
// that recording, and a stale/terminal audioId must be a no-op that never
// touches a newer sequential recording for the same meeting. This is the
// service-level guarantee that app/api/room/recording/stop/route.ts now
// relies on instead of re-deriving "whichever recording is active now". ────

test("stopRecording: a stale audioId for an already-finished recording is an idempotent no-op and never touches a newer sequential recording", async () => {
  const groupId = uniqueId("rec-stale-stop");
  const meetingId = uniqueId("meet");
  await createGroup(groupId);
  await createMeeting(meetingId, groupId);

  const stagingBase = await fs.mkdtemp(path.join(os.tmpdir(), "rec-test-"));
  const service = new RecordingService({
    stagingBaseDir: stagingBase,
    ffmpeg: fakeFfmpeg(),
    headObjectFn: async () => null,
    upload: async (_key, filePath) => ({ size: (await fs.stat(filePath)).size }),
  });

  try {
    // First (older) recording: started, stopped, and fully finalized.
    const first = await service.startRecording({
      meetingId,
      groupId,
      startedById: null,
      startedByName: "Teacher A",
    });
    await writeStagedUpload(stagingBase, first.id);
    const firstStop = await service.stopRecording({ audioId: first.id });
    assert.equal(firstStop.stopped, true);
    await firstStop.finalizePromise;

    const [firstFinal] = await db
      .select()
      .from(audioTable)
      .where(eq(audioTable.id, first.id))
      .limit(1);
    assert.equal(firstFinal.status, "ready", "sanity: first recording must be terminal already");

    // Ticket 13 decision 13: a new recording starts immediately for the same
    // meeting, sequential with the first.
    const second = await service.startRecording({
      meetingId,
      groupId,
      startedById: null,
      startedByName: "Teacher B",
    });
    await writeStagedUpload(stagingBase, second.id);

    // A delayed stop request arrives late, still carrying the OLD audioId
    // (e.g. the client drained buffered chunks for up to 2 minutes before
    // calling the stop endpoint, and a newer recording started meanwhile).
    // Stopping by that explicit, now-stale audioId must be a benign no-op —
    // never fall back to "stop whatever is active", which would kill `second`.
    const staleStop = await service.stopRecording({ audioId: first.id });
    assert.equal(
      staleStop.stopped,
      false,
      "a stop targeting an already-terminal audioId must be an idempotent no-op",
    );

    const [secondAfter] = await db
      .select()
      .from(audioTable)
      .where(eq(audioTable.id, second.id))
      .limit(1);
    assert.equal(
      secondAfter.status,
      "recording",
      "the newer sequential recording must be completely untouched by a stale stop targeting the old audioId",
    );
  } finally {
    await cleanup(groupId);
    await fs.rm(stagingBase, { recursive: true, force: true });
  }
});

test("stopRecording: explicit audioId targets exactly that recording, never a different active one", async () => {
  const groupId = uniqueId("rec-explicit-stop");
  const meetingA = uniqueId("meetA");
  const meetingB = uniqueId("meetB");
  await createGroup(groupId);
  await createMeeting(meetingA, groupId);
  await createMeeting(meetingB, groupId);

  const stagingBase = await fs.mkdtemp(path.join(os.tmpdir(), "rec-test-"));
  // headObjectFn/upload overrides: avoid hitting real S3/R2, and keep the
  // async finalize deterministic so we can await it below instead of racing
  // its fire-and-forget kickoff inside stopRecording.
  const service = new RecordingService({
    stagingBaseDir: stagingBase,
    ffmpeg: fakeFfmpeg(),
    headObjectFn: async () => null,
    upload: async (_key, filePath) => ({ size: (await fs.stat(filePath)).size }),
  });

  try {
    const recA = await service.startRecording({
      meetingId: meetingA,
      groupId,
      startedById: null,
      startedByName: "Teacher A",
    });
    const recB = await service.startRecording({
      meetingId: meetingB,
      groupId,
      startedById: null,
      startedByName: "Teacher B",
    });
    await writeStagedUpload(stagingBase, recA.id);

    const result = await service.stopRecording({ audioId: recA.id });
    assert.equal(result.stopped, true);
    assert.equal(result.meetingId, meetingA);
    await result.finalizePromise;

    const [aAfter] = await db.select().from(audioTable).where(eq(audioTable.id, recA.id)).limit(1);
    const [bAfter] = await db.select().from(audioTable).where(eq(audioTable.id, recB.id)).limit(1);
    assert.notEqual(aAfter.status, "recording", "the targeted recording must have been stopped");
    assert.equal(bAfter.status, "recording", "an unrelated active recording must be untouched");
  } finally {
    await cleanup(groupId);
    await fs.rm(stagingBase, { recursive: true, force: true });
  }
});

// ─── Finding 7: R2 upload success + DB persist (markReady) failure must
// leave the row retryable (`processing`), not terminally `failed`, and must
// not orphan the already-uploaded R2 object. The `fileSize` column is a
// Postgres `integer` (32-bit) — passing a value outside that range from a
// fake `upload` triggers a genuine driver-level error from the `markReady`
// UPDATE without needing to mock the `db` module at all. ───────────────────

test("finalize: upload succeeds but DB persist (markReady) fails -> row stays processing, not failed, and is later adopted via headObject", async () => {
  const groupId = uniqueId("rec-persist-fail");
  const meetingId = uniqueId("meet");
  await createGroup(groupId);
  await createMeeting(meetingId, groupId);

  const stagingBase = await fs.mkdtemp(path.join(os.tmpdir(), "rec-test-"));
  const { sink, events } = fakeObservability();
  let headObjectResult: { size: number; lastModified: Date } | null = null;
  const service = new RecordingService({
    stagingBaseDir: stagingBase,
    ffmpeg: fakeFfmpeg(),
    observability: sink,
    headObjectFn: async () => headObjectResult,
    // Simulates a genuinely successful R2 upload (real bytes went up), but
    // returns a fileSize that overflows the `integer` column so the
    // subsequent markReady() UPDATE throws a real Postgres error.
    upload: async () => ({ size: 9_007_199_254_740_991 }),
  });

  try {
    const row = await service.startRecording({
      meetingId,
      groupId,
      startedById: null,
      startedByName: "Teacher A",
    });
    await writeStagedUpload(stagingBase, row.id);

    const { finalizePromise } = await service.stopRecording({ audioId: row.id });
    await finalizePromise;

    const [afterFirstAttempt] = await db
      .select()
      .from(audioTable)
      .where(eq(audioTable.id, row.id))
      .limit(1);
    assert.equal(
      afterFirstAttempt.status,
      "processing",
      "a DB persist failure after a successful upload must NOT be misclassified as failed/upload-failed",
    );
    assert.notEqual(afterFirstAttempt.failureReason, "upload-failed");
    assert.ok(
      events.some((e) => e.event === "recording.persist_failed"),
      "the DB persist failure must be captured under its own distinct event, not r2_upload_failed",
    );
    assert.ok(
      !events.some((e) => e.event === "recording.r2_upload_failed"),
      "must not also report this as an upload failure — the upload itself succeeded",
    );

    // The re-finalize path (stuck-processing sweep re-entry / startup
    // reconcile) calls finalize() again for a still-`processing` row.
    // headObjectFn now reporting the object present (as it would be for
    // real, since the upload genuinely succeeded) must let it be adopted
    // without re-uploading.
    headObjectResult = { size: 4096, lastModified: new Date() };
    await service.finalize(row.id);

    const [adopted] = await db.select().from(audioTable).where(eq(audioTable.id, row.id)).limit(1);
    assert.equal(adopted.status, "ready", "the retry must adopt the already-uploaded object");
    assert.equal(adopted.fileSize, 4096);
  } finally {
    await cleanup(groupId);
    await fs.rm(stagingBase, { recursive: true, force: true });
  }
});

test("finalize: raw-fallback upload succeeds but DB persist fails -> row stays processing, not failed", async () => {
  const groupId = uniqueId("rec-persist-fail-fallback");
  const meetingId = uniqueId("meet");
  await createGroup(groupId);
  await createMeeting(meetingId, groupId);

  const stagingBase = await fs.mkdtemp(path.join(os.tmpdir(), "rec-test-"));
  const { sink, events } = fakeObservability();
  const service = new RecordingService({
    stagingBaseDir: stagingBase,
    ffmpeg: fakeFfmpeg({
      remux: async () => ({ ok: false, stderr: "moov atom missing" }),
      probeDuration: async () => 42,
    }),
    observability: sink,
    headObjectFn: async () => null,
    upload: async () => ({ size: 9_007_199_254_740_991 }), // overflows `integer`
  });

  try {
    const row = await service.startRecording({
      meetingId,
      groupId,
      startedById: null,
      startedByName: "Teacher A",
    });
    await writeStagedUpload(stagingBase, row.id);

    const { finalizePromise } = await service.stopRecording({ audioId: row.id });
    await finalizePromise;

    const [after] = await db.select().from(audioTable).where(eq(audioTable.id, row.id)).limit(1);
    assert.equal(after.status, "processing");
    assert.notEqual(after.failureReason, "upload-failed");
    assert.ok(events.some((e) => e.event === "recording.persist_failed"));
  } finally {
    await cleanup(groupId);
    await fs.rm(stagingBase, { recursive: true, force: true });
  }
});

// ─── Finding 8: the quiescence wait must run BEFORE every path that reads
// staged bytes, including the ffmpeg-missing raw-fallback path (it used to
// only guard the remux path). Verified by injecting a virtual clock (`now`)
// + an instant `sleep` so the wait's real 3s stable-window/poll logic still
// runs and converges deterministically, without a real-time delay, and by
// recording call order to confirm at least one quiescence poll tick happens
// before ffprobe/upload ever touch the staged file. ─────────────────────────

test("finalize: ffmpeg-missing raw-fallback path waits for staging quiescence before reading staged bytes", async () => {
  const groupId = uniqueId("rec-quiescence-raw");
  const meetingId = uniqueId("meet");
  await createGroup(groupId);
  await createMeeting(meetingId, groupId);

  const stagingBase = await fs.mkdtemp(path.join(os.tmpdir(), "rec-test-"));
  const callOrder: string[] = [];
  let clockMs = Date.parse("2026-01-01T00:00:00Z");

  const service = new RecordingService({
    stagingBaseDir: stagingBase,
    now: () => new Date(clockMs),
    sleep: async (ms) => {
      callOrder.push("sleep");
      clockMs += ms; // advance the virtual clock instead of really waiting
    },
    ffmpeg: fakeFfmpeg({
      isAvailable: async () => false,
      probeDuration: async (filePath) => {
        callOrder.push("probeDuration");
        return (await fs.stat(filePath)).size > 0 ? 10 : null;
      },
    }),
    headObjectFn: async () => null,
    upload: async (_key, filePath) => {
      callOrder.push("upload");
      return { size: (await fs.stat(filePath)).size };
    },
  });

  try {
    const row = await service.startRecording({
      meetingId,
      groupId,
      startedById: null,
      startedByName: "Teacher A",
    });
    await writeStagedUpload(stagingBase, row.id);

    const { finalizePromise } = await service.stopRecording({ audioId: row.id });
    await finalizePromise;

    const [final] = await db.select().from(audioTable).where(eq(audioTable.id, row.id)).limit(1);
    assert.equal(final.status, "ready", "sanity: the raw fallback must still succeed");

    assert.ok(callOrder.includes("sleep"), "the quiescence poll loop must have run at all");
    const firstSleep = callOrder.indexOf("sleep");
    const firstProbe = callOrder.indexOf("probeDuration");
    const firstUpload = callOrder.indexOf("upload");
    assert.ok(
      firstSleep < firstProbe,
      `quiescence wait must happen before the raw-fallback ffprobe read (order was: ${callOrder.join(",")})`,
    );
    assert.ok(
      firstSleep < firstUpload,
      `quiescence wait must happen before the raw-fallback upload read (order was: ${callOrder.join(",")})`,
    );
  } finally {
    await cleanup(groupId);
    await fs.rm(stagingBase, { recursive: true, force: true });
  }
});

// ─── Finding 9: raw-fallback terminal metadata must be internally
// consistent — DB `partial` must match what's broadcast, and a genuine
// upload FAILURE must be recorded as `upload-failed`, never the fallback
// reason that only explains why raw bytes were used in the first place. ────

test("finalize: raw-fallback upload FAILURE is recorded as upload-failed (not the fallback reason), with partial=true matching the broadcast", async () => {
  const groupId = uniqueId("rec-fallback-upload-fail");
  const meetingId = uniqueId("meet");
  await createGroup(groupId);
  await createMeeting(meetingId, groupId);

  const stagingBase = await fs.mkdtemp(path.join(os.tmpdir(), "rec-test-"));
  const service = new RecordingService({
    stagingBaseDir: stagingBase,
    ffmpeg: fakeFfmpeg({
      remux: async () => ({ ok: false, stderr: "moov atom missing" }),
      probeDuration: async () => 42, // raw bytes ARE validated/playable
    }),
    headObjectFn: async () => null,
    upload: async () => {
      throw new Error("simulated R2 outage");
    },
  });

  try {
    const row = await service.startRecording({
      meetingId,
      groupId,
      startedById: null,
      startedByName: "Teacher A",
    });
    await writeStagedUpload(stagingBase, row.id);

    const payload = await waitForRecordingNotify(
      (p) => p.type === "recording_status" && p.state === "finalized" && p.audioId === row.id,
      async () => {
        const { finalizePromise } = await service.stopRecording({ audioId: row.id });
        await finalizePromise;
      },
    );

    const [final] = await db.select().from(audioTable).where(eq(audioTable.id, row.id)).limit(1);
    assert.equal(final.status, "failed");
    assert.equal(
      final.failureReason,
      "upload-failed",
      "a genuine upload failure must never be recorded under the fallback reason (remux-fallback)",
    );
    assert.equal(final.partial, true, "DB partial must match what's broadcast below");
    assert.equal(payload.status, "failed");
    assert.equal(payload.partial, true, "broadcast and DB partial must agree");
  } finally {
    await cleanup(groupId);
    await fs.rm(stagingBase, { recursive: true, force: true });
  }
});

test("finalize: raw-unplayable failure persists partial=true in DB, matching the broadcast", async () => {
  const groupId = uniqueId("rec-raw-unplayable-partial");
  const meetingId = uniqueId("meet");
  await createGroup(groupId);
  await createMeeting(meetingId, groupId);

  const stagingBase = await fs.mkdtemp(path.join(os.tmpdir(), "rec-test-"));
  const service = new RecordingService({
    stagingBaseDir: stagingBase,
    ffmpeg: fakeFfmpeg({
      isAvailable: async () => false,
      probeDuration: async () => null, // ffprobe can't validate the raw bytes either
    }),
    headObjectFn: async () => null,
  });

  try {
    const row = await service.startRecording({
      meetingId,
      groupId,
      startedById: null,
      startedByName: "Teacher A",
    });
    await writeStagedUpload(stagingBase, row.id);

    const payload = await waitForRecordingNotify(
      (p) => p.type === "recording_status" && p.state === "finalized" && p.audioId === row.id,
      async () => {
        const { finalizePromise } = await service.stopRecording({ audioId: row.id });
        await finalizePromise;
      },
    );

    const [final] = await db.select().from(audioTable).where(eq(audioTable.id, row.id)).limit(1);
    assert.equal(final.status, "failed");
    assert.equal(final.failureReason, "raw-unplayable");
    assert.equal(
      final.partial,
      true,
      "DB partial must be persisted as true, matching the broadcast",
    );
    assert.equal(payload.partial, true);
  } finally {
    await cleanup(groupId);
    await fs.rm(stagingBase, { recursive: true, force: true });
  }
});
