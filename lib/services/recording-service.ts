import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { and, eq, inArray, sql } from "drizzle-orm";
import { DateTime } from "luxon";
import { nanoid } from "nanoid";
import { db } from "@/db";
import { audio as audioTable, meeting } from "@/db/schema";
import { recordingErrorDetails } from "@/lib/audio-recorder/diagnostics";
import { recordingServerDiagnostic } from "@/lib/audio-recorder/diagnostics-server";
import * as observability from "@/lib/observability";
import { headObject, uploadLargeObject } from "@/lib/s3-client";
import type { AudioRow } from "./audio-service";
import { isValidTimezone } from "./calendar-service";

/**
 * Injectable observability seam (same DI spirit as `ffmpeg`/`upload` below) —
 * defaults to the real Postgres-backed sink in lib/observability.ts, but lets
 * tests substitute a spy/no-op without needing to mock module imports.
 */
export interface ObservabilitySink {
  captureError(params: Omit<observability.CaptureErrorParams, "source">): Promise<number | null>;
  heartbeat: typeof observability.heartbeat;
  markHeartbeatAttempt: typeof observability.markHeartbeatAttempt;
}

const defaultObservability: ObservabilitySink = {
  captureError: (params) => observability.captureError({ source: "recording-service", ...params }),
  heartbeat: observability.heartbeat,
  markHeartbeatAttempt: observability.markHeartbeatAttempt,
};

type Logger = Pick<Console, "log" | "error">;

// Same Postgres NOTIFY channel the chat websocket already listens on
// (see server.mjs's `chatChannel` + `broadcast()`, which forwards any
// payload whose parsed JSON contains a `meetingId` to that meeting's
// sockets) — reusing it means no server.mjs change is needed to fan out
// `recording_status` events to meeting participants.
const RECORDING_NOTIFY_CHANNEL = "chat_messages";

// ─── Timing constants (see ticket13_14_audio_recorder_plan.md "Edge-case
// checklist" + the Phase 2a task brief for the exact numbers) ──────────────
// Chunks arrive every ~5s, so 20s is 4 missed chunks before we declare death —
// keeps worst-case partial-finalization latency (stale threshold + sweep
// interval) at ~30s per the spec, down from the old 45s+15s (~60s worst case).
const STALE_CHUNK_MS = 20_000; // no new bytes on disk for this long => recorder death
const NO_DATA_GRACE_MS = 90_000; // no staging dir at all for this long => no-data
const MAX_RECORDING_MS = 2 * 60 * 60 * 1000; // 2h hard cap (server backstop)
const STUCK_PROCESSING_MS = 10 * 60 * 1000; // re-run finalize if stuck this long
const ORPHAN_STAGING_MAX_AGE_MS = 60 * 60 * 1000; // 1h
export const SWEEP_INTERVAL_MS = 10_000;
// Bounded scan for the per-sweep terminal-staging self-heal (see
// pruneTerminalStagingDirs) — same spirit as server.mjs's staging-capacity
// aggregate scan cap: under the exact disk-pressure scenario this exists to
// help with, an unbounded walk of the staging root would itself add cost.
const PRUNE_SCAN_MAX_DIRS = 500;

// ─── Finalize quiescence guard (FIX 4): before remuxing the staged upload
// file, make sure an already-authorized tus PATCH isn't still appending to
// it — otherwise ffmpeg can remux a file whose tail gets written a moment
// later, truncating it. Poll mtime+size until unchanged for
// QUIESCENCE_STABLE_MS, capped at QUIESCENCE_MAX_WAIT_MS (then proceed
// anyway — better a possibly-truncated clip than one that never finalizes).
const QUIESCENCE_POLL_MS = 500;
const QUIESCENCE_STABLE_MS = 3_000;
const QUIESCENCE_MAX_WAIT_MS = 30_000;

export class AlreadyRecordingError extends Error {
  constructor(meetingId: string) {
    super(`Meeting ${meetingId} already has an active recording`);
    this.name = "AlreadyRecordingError";
  }
}

// ─── Staging layout (shared contract with server.mjs's tus mount — see the
// plan doc). Base dir is overridable via AUDIO_STAGING_DIR for prod/dev, and
// via the constructor option for tests. ────────────────────────────────────
export function defaultStagingBaseDir(): string {
  return process.env.AUDIO_STAGING_DIR || path.join(os.tmpdir(), "concerto-audio-staging");
}

// ─── Pure helpers (unit-testable without DB/fs/ffmpeg) ─────────────────────

const MAX_RECORDING_NAME_LENGTH = 32;
const RECORDING_TIMESTAMP_LENGTH = 14;
const RECORDING_NAME_SEPARATOR = " · ";
const MAX_MEETING_NAME_LENGTH =
  MAX_RECORDING_NAME_LENGTH - RECORDING_TIMESTAMP_LENGTH - RECORDING_NAME_SEPARATOR.length;

/** A recording name no longer than 32 characters in the meeting's timezone. */
export function generateRecordingName(
  meetingName: string,
  startedAt: Date,
  timezone: string | null,
): string {
  const zone = timezone && isValidTimezone(timezone) ? timezone : "UTC";
  const formatted = DateTime.fromJSDate(startedAt, { zone }).toFormat("dd/LL/yy HH:mm");
  const meetingNameCharacters = [...meetingName.trim()];
  const compactMeetingName =
    meetingNameCharacters.length > MAX_MEETING_NAME_LENGTH
      ? `${meetingNameCharacters.slice(0, MAX_MEETING_NAME_LENGTH - 1).join("")}…`
      : meetingNameCharacters.join("");

  return `${compactMeetingName}${RECORDING_NAME_SEPARATOR}${formatted}`;
}

export type SweepAction =
  | { type: "none" }
  | { type: "stop"; partial: boolean; failureReason: string | null };

/**
 * Decides what (if anything) the sweep should do about one `status='recording'`
 * row, given the current staged-upload file's mtime (cadence watchdog — the
 * bridge to server.mjs's tus writer, which never signals us in-process).
 */
export function classifyActiveRecording(params: {
  now: Date;
  startedAt: Date;
  stagingExists: boolean;
  stagingMtime: Date | null;
}): SweepAction {
  const { now, startedAt, stagingExists, stagingMtime } = params;
  const ageMs = now.getTime() - startedAt.getTime();

  if (ageMs >= MAX_RECORDING_MS) {
    return { type: "stop", partial: false, failureReason: "max-duration" };
  }

  if (!stagingExists) {
    if (ageMs >= NO_DATA_GRACE_MS) {
      return { type: "stop", partial: true, failureReason: "no-data" };
    }
    return { type: "none" };
  }

  if (stagingMtime && now.getTime() - stagingMtime.getTime() >= STALE_CHUNK_MS) {
    return { type: "stop", partial: true, failureReason: "recorder-death" };
  }

  return { type: "none" };
}

export function isStuckProcessing(params: {
  now: Date;
  updatedAt: Date;
  hasFinalizeLock: boolean;
}): boolean {
  if (params.hasFinalizeLock) return false;
  return params.now.getTime() - params.updatedAt.getTime() >= STUCK_PROCESSING_MS;
}

export function isOrphanStagingDir(params: {
  now: Date;
  dirMtime: Date;
  isActiveRow: boolean;
}): boolean {
  if (params.isActiveRow) return false;
  return params.now.getTime() - params.dirMtime.getTime() >= ORPHAN_STAGING_MAX_AGE_MS;
}

/**
 * drizzle-orm 0.45's postgres-js driver wraps every query error in a
 * `DrizzleQueryError`, with the raw `postgres` package error (which carries
 * `code`/`constraint_name`) attached at `.cause` — so a naive check of
 * `err.code` on the outer error never matches. Walk the `.cause` chain
 * defensively (in case of further wrapping) to find the actual driver error.
 */
function isUniqueViolation(err: unknown, constraintName: string): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 10 && current && typeof current === "object"; depth++) {
    const e = current as { code?: string; constraint_name?: string; cause?: unknown };
    if (e.code === "23505" && e.constraint_name === constraintName) return true;
    current = e.cause;
  }
  return false;
}

// ─── ffmpeg/ffprobe boundary (injectable for tests — "test the state machine,
// not ffmpeg itself") ───────────────────────────────────────────────────────

export interface FfmpegRunner {
  isAvailable(): Promise<boolean>;
  /** `ffmpeg -y -fflags +genpts -i <in> -c copy <out>` */
  remux(inputPath: string, outputPath: string): Promise<{ ok: boolean; stderr: string }>;
  /** `ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 <file>` */
  probeDuration(filePath: string): Promise<number | null>;
}

function runProcess(
  command: string,
  args: string[],
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn(command, args);
    } catch (err) {
      resolve({ code: null, stdout: "", stderr: err instanceof Error ? err.message : String(err) });
      return;
    }
    let stdout = "";
    let stderr = "";
    proc.stdout?.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    proc.stderr?.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    proc.on("error", (err) => {
      resolve({ code: null, stdout, stderr: err instanceof Error ? err.message : String(err) });
    });
    proc.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

export class SpawnFfmpegRunner implements FfmpegRunner {
  async isAvailable(): Promise<boolean> {
    const result = await runProcess("ffmpeg", ["-version"]);
    return result.code === 0;
  }

  async remux(inputPath: string, outputPath: string): Promise<{ ok: boolean; stderr: string }> {
    const result = await runProcess("ffmpeg", [
      "-y",
      "-fflags",
      "+genpts",
      "-i",
      inputPath,
      "-c",
      "copy",
      outputPath,
    ]);
    return { ok: result.code === 0, stderr: result.stderr };
  }

  async probeDuration(filePath: string): Promise<number | null> {
    const result = await runProcess("ffprobe", [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      filePath,
    ]);
    if (result.code !== 0) return null;
    const value = Number.parseFloat(result.stdout.trim());
    return Number.isFinite(value) ? Math.round(value) : null;
  }
}

// ─── Per-audioId in-process finalize lock (globalThis, survives dev hot
// reload — same precedent as lib/room-store.ts's creation/restore locks) ───
const globalLocks = globalThis as unknown as {
  __recordingFinalizeLocks?: Map<string, Promise<void>>;
  __recordingBackgroundJobsStarted?: boolean;
};
if (!globalLocks.__recordingFinalizeLocks) {
  globalLocks.__recordingFinalizeLocks = new Map<string, Promise<void>>();
}
const finalizeLocks = globalLocks.__recordingFinalizeLocks;

export interface StopRecordingResult {
  audioId: string;
  /** false when the row was already out of `recording` status — idempotent no-op. */
  stopped: boolean;
  meetingId: string | null;
  /**
   * The finalize pipeline runs fire-and-forget from inside `stopRecording` so
   * callers that must not block (e.g. `endMeeting`'s room teardown) can
   * `await stopRecording(...)` without waiting on ffmpeg/R2. Tests that need
   * to observe the end state can additionally `await` this.
   */
  finalizePromise: Promise<void> | null;
}

export interface RecordingServiceOptions {
  now?: () => Date;
  logger?: Logger;
  stagingBaseDir?: string;
  ffmpeg?: FfmpegRunner;
  upload?: typeof uploadLargeObject;
  headObjectFn?: typeof headObject;
  /** Injectable for tests, same spirit as `now` — avoid real waits in the finalize quiescence guard. */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable observability seam — defaults to the real Postgres-backed sink. */
  observability?: ObservabilitySink;
}

export class RecordingService {
  private readonly now: () => Date;
  private readonly logger: Logger;
  private readonly stagingBase: string;
  private readonly ffmpeg: FfmpegRunner;
  private readonly uploadFn: typeof uploadLargeObject;
  private readonly headObjectFn: typeof headObject;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly obs: ObservabilitySink;

  constructor(options: RecordingServiceOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.logger = options.logger ?? console;
    this.stagingBase = options.stagingBaseDir ?? defaultStagingBaseDir();
    this.ffmpeg = options.ffmpeg ?? new SpawnFfmpegRunner();
    this.uploadFn = options.upload ?? uploadLargeObject;
    this.headObjectFn = options.headObjectFn ?? headObject;
    this.sleepFn = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.obs = options.observability ?? defaultObservability;
    this.diag("service.constructed", { stagingBase: this.stagingBase });
  }

  private diag(event: string, context: Record<string, unknown> = {}): void {
    recordingServerDiagnostic(event, { subsystem: "recording-service", ...context });
  }

  private stagingDir(audioId: string): string {
    return path.join(this.stagingBase, audioId);
  }

  private uploadFilePath(audioId: string): string {
    return path.join(this.stagingDir(audioId), "upload");
  }

  private r2Key(groupId: string, meetingId: string, audioId: string): string {
    return `audio-recordings/${groupId}/${meetingId}/${audioId}.webm`;
  }

  private async notify(meetingId: string, payload: Record<string, unknown>): Promise<void> {
    const json = JSON.stringify({ meetingId, ...payload });
    this.diag("notify.started", { meetingId, payload, channel: RECORDING_NOTIFY_CHANNEL });
    try {
      await db.execute(sql`select pg_notify(${RECORDING_NOTIFY_CHANNEL}, ${json})`);
      this.diag("notify.finished", { meetingId, payload });
    } catch (err) {
      this.diag("notify.failed", { meetingId, payload, ...recordingErrorDetails(err) });
      this.logger.error("[recording-service] pg_notify failed:", err);
      // Recording succeeded but no client learns the state change — high
      // severity: without this, listeners can be stuck showing stale state.
      this.obs
        .captureError({
          event: "recording.notify_failed",
          severity: "error",
          error: err,
          meetingId,
          context: { payload },
        })
        .catch(() => {});
    }
  }

  /** Announces that `finalize()` reached a terminal outcome for `audioId`, so
   * in-meeting clip lists (which only refetch on started/stopped) learn the
   * clip is playable (or gave up) without waiting on a poll. */
  private async notifyFinalized(
    meetingId: string,
    audioId: string,
    status: "ready" | "failed",
    partial: boolean,
  ): Promise<void> {
    await this.notify(meetingId, {
      type: "recording_status",
      state: "finalized",
      audioId,
      status,
      partial,
    });
  }

  /**
   * Ensures the boot-time reconciliation + 15s sweep loop are running.
   * Idempotent (globalThis-guarded) — safe to call from multiple entry
   * points (instrumentation.ts's register(), and defensively from the API
   * routes in case instrumentation doesn't fire for this deployment's
   * custom-server setup).
   */
  ensureBackgroundJobsStarted(): void {
    if (globalLocks.__recordingBackgroundJobsStarted) return;
    globalLocks.__recordingBackgroundJobsStarted = true;

    this.startupReconcile().catch((err) => {
      this.logger.error("[recording-service] startupReconcile failed:", err);
      // Critical: a failed startup reconcile is not retried (the
      // globalThis-guarded "started" flag above is already set), so
      // dangling rows from before the restart can linger indefinitely.
      this.obs
        .captureError({ event: "recording.reconcile_failed", severity: "fatal", error: err })
        .catch(() => {});
    });

    const interval = setInterval(() => {
      this.runSweepWithHeartbeat();
    }, SWEEP_INTERVAL_MS);
    interval.unref?.();
  }

  // ─── Public API ──────────────────────────────────────────────────────────

  async startRecording(params: {
    meetingId: string;
    groupId: string;
    startedById: string | null;
    startedByName: string;
  }): Promise<AudioRow> {
    const { meetingId, groupId, startedById, startedByName } = params;
    this.diag("row.start.requested", params);

    const [meetingRow] = await db
      .select({ name: meeting.name, scheduleTimezone: meeting.scheduleTimezone })
      .from(meeting)
      .where(eq(meeting.id, meetingId))
      .limit(1);
    if (!meetingRow) {
      throw new Error(`Meeting ${meetingId} not found`);
    }

    const startedAt = this.now();
    const name = generateRecordingName(meetingRow.name, startedAt, meetingRow.scheduleTimezone);
    const id = nanoid();
    const recorderSessionId = randomUUID();
    this.diag("row.start.identifiers_created", {
      audioId: id,
      recorderSessionId,
      meetingId,
      groupId,
      startedById,
      startedByName,
      startedAt,
      name,
    });

    let row: AudioRow;
    try {
      const [inserted] = await db
        .insert(audioTable)
        .values({
          id,
          groupId,
          meetingId,
          name,
          startedById,
          startedAt,
          status: "recording",
          recorderSessionId,
        })
        .returning();
      row = inserted;
      this.diag("row.created", { audioId: id, recorderSessionId, row });
    } catch (err) {
      this.diag("row.create.failed", {
        audioId: id,
        recorderSessionId,
        meetingId,
        groupId,
        ...recordingErrorDetails(err),
      });
      if (isUniqueViolation(err, "audio_meeting_active_uq")) {
        throw new AlreadyRecordingError(meetingId);
      }
      throw err;
    }

    await this.notify(meetingId, {
      type: "recording_status",
      state: "started",
      audioId: id,
      startedByName,
    });

    this.diag("row.start.completed", { audioId: id, recorderSessionId, meetingId, row });

    return row;
  }

  async stopRecording(params: {
    audioId: string;
    partial?: boolean;
    failureReason?: string | null;
  }): Promise<StopRecordingResult> {
    const { audioId, partial = false, failureReason = null } = params;
    const endedAt = this.now();
    this.diag("row.stop.requested", { audioId, partial, failureReason, endedAt });

    const [row] = await db
      .update(audioTable)
      .set({ status: "processing", endedAt, partial, failureReason, updatedAt: endedAt })
      .where(and(eq(audioTable.id, audioId), eq(audioTable.status, "recording")))
      .returning();

    if (!row) {
      // Already stopped by a concurrent caller (duplicate stop / race with the
      // sweep) — benign, idempotent no-op.
      this.diag("row.stop.noop", { audioId, partial, failureReason });
      return { audioId, stopped: false, meetingId: null, finalizePromise: null };
    }

    this.diag("row.stop.cas_succeeded", { audioId, partial, failureReason, row });

    await this.notify(row.meetingId, {
      type: "recording_status",
      state: "stopped",
      audioId,
      partial,
      failureReason,
    });

    const finalizePromise = this.finalize(audioId).catch((err) => {
      this.diag("finalize.failed", { audioId, trigger: "stop", ...recordingErrorDetails(err) });
      this.logger.error(`[recording-service] finalize failed for ${audioId}:`, err);
      // Critical: the row can be left stuck in "processing" and the caller
      // (e.g. the stop route, or endMeeting's teardown) has already moved on.
      this.obs
        .captureError({
          event: "recording.finalize_failed",
          severity: "fatal",
          error: err,
          groupId: row.groupId,
          meetingId: row.meetingId,
          audioId,
          context: { trigger: "stop" },
        })
        .catch(() => {});
    });

    this.diag("finalize.scheduled", { audioId, meetingId: row.meetingId, trigger: "stop" });

    return { audioId, stopped: true, meetingId: row.meetingId, finalizePromise };
  }

  /** Idempotent, per-audioId locked. Safe to call repeatedly / concurrently for the same id. */
  async finalize(audioId: string): Promise<void> {
    const existing = finalizeLocks.get(audioId);
    if (existing) {
      this.diag("finalize.joined_existing", { audioId });
      return existing;
    }

    this.diag("finalize.lock_acquired", { audioId });
    const promise = this.runFinalize(audioId).finally(() => {
      finalizeLocks.delete(audioId);
      this.diag("finalize.lock_released", { audioId });
    });
    finalizeLocks.set(audioId, promise);
    return promise;
  }

  private async markReady(
    audioId: string,
    fields: {
      r2Key: string;
      fileSize: number;
      durationSec: number | null;
      mimeType: string;
      partial: boolean;
      failureReason?: string | null;
    },
  ): Promise<void> {
    this.diag("row.mark_ready.started", { audioId, fields });
    const finalizedAt = this.now();
    await db
      .update(audioTable)
      .set({
        status: "ready",
        r2Key: fields.r2Key,
        fileSize: fields.fileSize,
        durationSec: fields.durationSec,
        mimeType: fields.mimeType,
        partial: fields.partial,
        failureReason: fields.failureReason ?? null,
        finalizedAt,
        updatedAt: finalizedAt,
      })
      .where(and(eq(audioTable.id, audioId), eq(audioTable.status, "processing")));
    this.diag("row.mark_ready.finished", { audioId, fields, finalizedAt });
  }

  private async markFailed(
    audioId: string,
    failureReason: string,
    options?: { fromStatus?: "recording" | "processing"; partial?: boolean },
  ): Promise<void> {
    const fromStatus = options?.fromStatus ?? "processing";
    const now = this.now();
    this.diag("row.mark_failed.started", {
      audioId,
      failureReason,
      fromStatus,
      partial: options?.partial,
    });
    await db
      .update(audioTable)
      .set({
        status: "failed",
        failureReason,
        updatedAt: now,
        // Finding 9: whenever the terminal broadcast is going to say
        // `partial:true`, the DB row must say the same thing — otherwise the
        // dashboard/in-meeting clip list (which reads the DB, not the
        // ephemeral broadcast) disagrees with what everyone was just told.
        ...(options?.partial !== undefined ? { partial: options.partial } : {}),
      })
      .where(and(eq(audioTable.id, audioId), eq(audioTable.status, fromStatus)));
    this.diag("row.mark_failed.finished", {
      audioId,
      failureReason,
      fromStatus,
      partial: options?.partial,
      now,
    });
  }

  private async cleanupStaging(dir: string): Promise<void> {
    this.diag("staging.cleanup.started", { dir });
    await fs.rm(dir, { recursive: true, force: true }).catch((err) => {
      this.diag("staging.cleanup.failed", { dir, ...recordingErrorDetails(err) });
      this.logger.error(`[recording-service] failed to remove staging dir ${dir}:`, err);
      // Medium severity — disk growth, not user-visible.
      this.obs
        .captureError({
          event: "recording.staging_cleanup_failed",
          severity: "warning",
          error: err,
          context: { dir },
        })
        .catch(() => {});
    });
    this.diag("staging.cleanup.finished", { dir });
  }

  /**
   * FIX 4: stop/watchdog can CAS a row to "processing" and kick off finalize
   * while a tus PATCH that was authorized moments earlier is still appending
   * bytes to the same staged file (the writer isn't in-process, so we can't
   * just await it) — remuxing mid-write truncates the tail. Poll the file's
   * mtime+size until unchanged for `QUIESCENCE_STABLE_MS` consecutive
   * milliseconds, capped at `QUIESCENCE_MAX_WAIT_MS` total (then proceed
   * anyway rather than block finalize forever on a wedged writer).
   */
  private async waitForStagingQuiescence(uploadPath: string): Promise<void> {
    this.diag("staging.quiescence.started", { uploadPath });
    const deadline = this.now().getTime() + QUIESCENCE_MAX_WAIT_MS;
    let lastSignature: string | null = null;
    let stableSince: number | null = null;

    for (;;) {
      let signature: string;
      try {
        const st = await fs.stat(uploadPath);
        signature = `${st.size}:${st.mtimeMs}`;
      } catch {
        signature = "missing";
      }

      const nowMs = this.now().getTime();
      if (signature === lastSignature) {
        if (stableSince === null) stableSince = nowMs;
        if (nowMs - stableSince >= QUIESCENCE_STABLE_MS) {
          this.diag("staging.quiescence.reached", { uploadPath, signature, stableSince, nowMs });
          return;
        }
      } else {
        lastSignature = signature;
        stableSince = nowMs;
      }

      if (nowMs >= deadline) {
        this.logger.log(
          `[recording-service] quiescence wait timed out for ${uploadPath}, proceeding anyway`,
        );
        this.diag("staging.quiescence.timed_out", { uploadPath, signature, deadline, nowMs });
        return;
      }
      await this.sleepFn(QUIESCENCE_POLL_MS);
    }
  }

  private async runFinalize(audioId: string): Promise<void> {
    const finalizeStartedAt = this.now();
    this.diag("finalize.started", { audioId, finalizeStartedAt });
    const [row] = await db.select().from(audioTable).where(eq(audioTable.id, audioId)).limit(1);
    if (!row) {
      this.diag("finalize.row_missing", { audioId });
      this.logger.error(`[recording-service] finalize: audio row ${audioId} not found`);
      return;
    }
    if (row.status === "ready" || row.status === "failed") {
      this.diag("finalize.already_terminal", { audioId, status: row.status, row });
      // Already finalized — nothing to do (idempotent re-entry, e.g. duplicate
      // stop or sweep re-run racing a finalize that already completed).
      return;
    }
    if (row.status !== "processing") {
      this.diag("finalize.unexpected_status", { audioId, status: row.status, row });
      this.logger.error(
        `[recording-service] finalize called for ${audioId} in unexpected status "${row.status}"`,
      );
      return;
    }

    const dir = this.stagingDir(audioId);
    const uploadPath = this.uploadFilePath(audioId);
    const key = this.r2Key(row.groupId, row.meetingId, audioId);
    this.diag("finalize.paths_resolved", { audioId, row, dir, uploadPath, key });

    // Restart-safety: the R2 object may already exist from a prior finalize
    // attempt that uploaded successfully but crashed before the DB CAS to
    // "ready" landed. Adopt it instead of re-uploading. headObjectFn already
    // distinguishes a genuine 404 (returns null) from a real error (throws) —
    // a blanket `.catch(() => null)` here would misclassify an outage/
    // permission error as "no prior upload", so capture the real-error case
    // before falling back to the same null treatment (still best-effort: a
    // failed recovery check must not abort finalize, just proceed as if
    // nothing was previously uploaded).
    const existingObject = await this.headObjectFn(key).catch((err) => {
      this.diag("r2.recovery_check.failed", { audioId, key, ...recordingErrorDetails(err) });
      this.logger.error(`[recording-service] R2 recovery check failed for ${audioId}:`, err);
      this.obs
        .captureError({
          event: "recording.r2_recovery_check_failed",
          severity: "error",
          error: err,
          groupId: row.groupId,
          meetingId: row.meetingId,
          audioId,
          context: { key },
        })
        .catch(() => {});
      return null;
    });
    this.diag("r2.recovery_check.finished", { audioId, key, existingObject });
    if (existingObject) {
      await this.markReady(audioId, {
        r2Key: key,
        fileSize: existingObject.size,
        durationSec: row.durationSec ?? null,
        mimeType: row.mimeType ?? "audio/webm",
        partial: row.partial,
        failureReason: row.failureReason,
      });
      await this.cleanupStaging(dir);
      await this.notifyFinalized(row.meetingId, audioId, "ready", row.partial);
      this.diag("finalize.adopted_existing_object", { audioId, key, existingObject });
      return;
    }

    let stagedStat: { size: number } | null = null;
    try {
      const s = await fs.stat(uploadPath);
      stagedStat = { size: s.size };
    } catch {
      stagedStat = null;
    }

    this.diag("staging.inspected", { audioId, uploadPath, stagedStat });

    if (!stagedStat || stagedStat.size === 0) {
      await this.markFailed(audioId, "no-data");
      // Terminal, never retried — safe to reclaim the (empty/near-empty)
      // staging dir immediately (Ticket 14 review finding 10).
      await this.cleanupStaging(dir);
      await this.notifyFinalized(row.meetingId, audioId, "failed", row.partial);
      this.diag("finalize.no_data", { audioId, uploadPath, row });
      return;
    }

    // FIX 4 / finding 8: wait for in-flight tus writes to this staged file to
    // settle BEFORE any path that reads its bytes — this must run ahead of
    // BOTH the remux-available branch below (ffmpeg reads the whole file) and
    // the ffmpeg-missing raw-fallback branch (which probes/uploads the same
    // raw bytes directly). It used to run only right before the remux call,
    // so the raw-fallback branch could read (and upload) a staged file whose
    // tail was still being appended by an authorized-but-in-flight tus PATCH,
    // truncating the clip or causing a false `raw-unplayable`. See
    // waitForStagingQuiescence's doc comment for the wait/timeout shape.
    await this.waitForStagingQuiescence(uploadPath);

    const ffmpegAvailable = await this.ffmpeg.isAvailable().catch(() => false);
    this.diag("ffmpeg.availability_checked", { audioId, ffmpegAvailable });
    if (!ffmpegAvailable) {
      // Fatal beyond this one clip (every finalize will fail identically
      // until ffmpeg is reinstalled/fixed in the container image) — but the
      // raw staged WebM is still known non-empty at this point (checked
      // above), so finding 9(a): don't discard it outright. Fall back to the
      // same "upload the raw bytes, validate with ffprobe first" path used
      // when remux itself fails (below) rather than duplicating it.
      this.obs
        .captureError({
          event: "recording.ffmpeg_missing",
          severity: "fatal",
          groupId: row.groupId,
          meetingId: row.meetingId,
          audioId,
        })
        .catch(() => {});
      await this.uploadRawFallback(audioId, row, uploadPath, key, dir, "ffmpeg-missing-raw");
      return;
    }

    const remuxedPath = path.join(dir, "out.webm");
    let remuxResult = await this.ffmpeg.remux(uploadPath, remuxedPath);
    this.diag("ffmpeg.remux.finished", { audioId, uploadPath, remuxedPath, remuxResult });

    // Some ffmpeg wrappers/process races can report exit 0 without leaving a
    // usable output. Never upload or mark ready from a missing/empty remux.
    if (remuxResult.ok) {
      try {
        const outputStat = await fs.stat(remuxedPath);
        if (!outputStat.isFile() || outputStat.size === 0) {
          remuxResult = { ok: false, stderr: "ffmpeg produced an empty remux output" };
        }
      } catch {
        remuxResult = { ok: false, stderr: "ffmpeg did not produce a remux output" };
      }
    }

    if (remuxResult.ok) {
      const durationSec = await this.ffmpeg.probeDuration(remuxedPath).catch(() => null);
      this.diag("ffmpeg.probe.finished", { audioId, remuxedPath, durationSec });

      // Finding 7: the R2 upload and the subsequent DB persist (markReady)
      // are two DIFFERENT failure domains and must not share a try/catch. A
      // transient DB error striking AFTER a successful upload used to be
      // misclassified as `upload-failed` (terminal, never retried), which
      // both lied about what actually failed and orphaned the just-uploaded
      // R2 object (nothing would ever adopt it, since the row was terminal).
      let uploadedSize: number;
      try {
        const uploaded = await this.uploadFn(key, remuxedPath, "audio/webm");
        uploadedSize = uploaded.size;
        this.diag("r2.upload.finished", { audioId, key, sourcePath: remuxedPath, uploaded });
      } catch (err) {
        this.diag("r2.upload.failed", {
          audioId,
          key,
          sourcePath: remuxedPath,
          ...recordingErrorDetails(err),
        });
        this.logger.error(`[recording-service] upload failed for ${audioId}:`, err);
        this.obs
          .captureError({
            event: "recording.r2_upload_failed",
            severity: "error",
            error: err,
            groupId: row.groupId,
            meetingId: row.meetingId,
            audioId,
            context: { key },
          })
          .catch(() => {});
        await this.markFailed(audioId, "upload-failed");
        // Terminal (sweep never retries a `failed` row) — leaving the
        // remuxed/raw bytes staged after this would only ever help a
        // re-finalize path that doesn't exist, and repeated R2 failures
        // across meetings otherwise accumulate on disk forever (Ticket 14
        // review finding 10).
        await this.cleanupStaging(dir);
        await this.notifyFinalized(row.meetingId, audioId, "failed", row.partial);
        return;
      }

      try {
        await this.markReady(audioId, {
          r2Key: key,
          fileSize: uploadedSize,
          durationSec,
          mimeType: "audio/webm",
          partial: row.partial,
          failureReason: row.failureReason,
        });
        await this.cleanupStaging(dir);
        await this.notifyFinalized(row.meetingId, audioId, "ready", row.partial);
        this.diag("finalize.ready", {
          audioId,
          key,
          uploadedSize,
          durationSec,
          durationMs: this.now().getTime() - finalizeStartedAt.getTime(),
        });
      } catch (err) {
        this.diag("finalize.persist_failed", { audioId, key, ...recordingErrorDetails(err) });
        this.logger.error(
          `[recording-service] DB persist (markReady) failed after a successful upload for ${audioId}:`,
          err,
        );
        this.obs
          .captureError({
            event: "recording.persist_failed",
            severity: "error",
            error: err,
            groupId: row.groupId,
            meetingId: row.meetingId,
            audioId,
            context: { key, stage: "markReady" },
          })
          .catch(() => {});
        // Do NOT mark this row `failed` — the R2 object is already there.
        // Leave it in `processing` (retryable): the stuck-processing sweep
        // re-entry (isStuckProcessing) or the next startup reconcile will
        // call finalize() again, and runFinalize's headObject-adopt check at
        // the top of the function will find this exact key already uploaded
        // and adopt it (markReady + cleanup) without re-uploading. Leave the
        // staging dir in place too — the adopt path cleans it up itself once
        // it succeeds.
      }
      return;
    }

    // Remux failed but we still have the raw contiguous WebM bytes tus wrote
    // — upload the raw stream as a partial clip rather than lose it, subject
    // to the same ffprobe-playability check as the ffmpeg-missing path above.
    this.logger.error(`[recording-service] remux failed for ${audioId}: ${remuxResult.stderr}`);
    this.obs
      .captureError({
        event: "recording.remux_failed",
        severity: "error",
        error: new Error(remuxResult.stderr || "ffmpeg remux failed with no stderr"),
        groupId: row.groupId,
        meetingId: row.meetingId,
        audioId,
        context: { stderr: remuxResult.stderr },
      })
      .catch(() => {});
    await this.uploadRawFallback(audioId, row, uploadPath, key, dir, "remux-fallback");
  }

  /**
   * Finding 9: shared "upload the raw staged WebM as a best-effort partial
   * clip" path, used both when ffmpeg is unavailable (9a) and when a remux
   * attempt itself failed (the pre-existing path). Never marks the row
   * `ready` on unvalidated say-so — 9(b): if `ffprobe` can't read a duration
   * out of the raw file either, there's no positive evidence it's playable
   * (remux already failed or never ran), so the row is marked `failed`
   * (`raw-unplayable`) instead of being exposed as a clean, playable `ready`
   * clip. Only a successful probe (positive evidence) proceeds to upload +
   * `ready`+`partial`.
   */
  private async uploadRawFallback(
    audioId: string,
    row: AudioRow,
    uploadPath: string,
    key: string,
    dir: string,
    okFailureReason: string,
  ): Promise<void> {
    const rawDurationSec = await this.ffmpeg.probeDuration(uploadPath).catch(() => null);
    if (rawDurationSec === null) {
      this.obs
        .captureError({
          event: "recording.raw_unplayable",
          severity: "error",
          groupId: row.groupId,
          meetingId: row.meetingId,
          audioId,
          context: { reason: okFailureReason },
        })
        .catch(() => {});
      // Finding 9: this row never becomes playable, but we still tell every
      // listener `partial:true` (via notifyFinalized below) — persist that
      // same `partial:true` into the DB so the broadcast and the row agree;
      // the DB previously kept whatever `partial` stopRecording had CAS'd in
      // (often `false`), silently contradicting what everyone was just told.
      await this.markFailed(audioId, "raw-unplayable", { partial: true });
      // Terminal, never retried — same reclaim rationale as the no-data/
      // upload-failed paths above (Ticket 14 review finding 10).
      await this.cleanupStaging(dir);
      await this.notifyFinalized(row.meetingId, audioId, "failed", true);
      return;
    }

    // Finding 7 (raw-fallback side): same upload-vs-persist error-domain
    // split as the main remux-success path above — a DB failure after a
    // successful raw-bytes upload must not be misreported as an upload
    // failure, and must not orphan the just-uploaded R2 object behind a
    // terminal row.
    let uploadedSize: number;
    try {
      const uploaded = await this.uploadFn(key, uploadPath, "audio/webm");
      uploadedSize = uploaded.size;
    } catch (err) {
      this.logger.error(`[recording-service] raw fallback upload failed for ${audioId}:`, err);
      // The recording is unrecoverable at this point — remux/ffmpeg was
      // already unavailable/failing AND the raw-bytes fallback upload also
      // failed.
      this.obs
        .captureError({
          event: "recording.raw_fallback_upload_failed",
          severity: "fatal",
          error: err,
          groupId: row.groupId,
          meetingId: row.meetingId,
          audioId,
          context: { key },
        })
        .catch(() => {});
      // Finding 9: a genuine upload FAILURE must be recorded as
      // `upload-failed`, never `okFailureReason` (that reason describes why
      // we fell back to raw bytes in the first place — e.g.
      // `remux-fallback`/`ffmpeg-missing-raw` — not why the upload of those
      // raw bytes then failed; recording the fallback reason here used to
      // make a failed upload look like a successful-but-degraded clip).
      await this.markFailed(audioId, "upload-failed", { partial: true });
      // Terminal — same reclaim rationale as above (Ticket 14 review
      // finding 10).
      await this.cleanupStaging(dir);
      await this.notifyFinalized(row.meetingId, audioId, "failed", true);
      return;
    }

    try {
      await this.markReady(audioId, {
        r2Key: key,
        fileSize: uploadedSize,
        durationSec: rawDurationSec,
        mimeType: "audio/webm",
        partial: true,
        failureReason: okFailureReason,
      });
      await this.cleanupStaging(dir);
      await this.notifyFinalized(row.meetingId, audioId, "ready", true);
    } catch (err) {
      this.logger.error(
        `[recording-service] DB persist (markReady) failed after a successful raw-fallback upload for ${audioId}:`,
        err,
      );
      this.obs
        .captureError({
          event: "recording.persist_failed",
          severity: "error",
          error: err,
          groupId: row.groupId,
          meetingId: row.meetingId,
          audioId,
          context: { key, stage: "markReady", fallback: true },
        })
        .catch(() => {});
      // Do NOT mark failed — leave it `processing` (retryable), same
      // rationale as the main remux-success path's persist-failure branch:
      // the next re-finalize adopts the already-uploaded object via the
      // headObject-adopt path at the top of runFinalize.
    }
  }

  /** Cadence watchdog + 2h backstop + stuck-processing recovery. Call every ~15s. */
  async sweep(): Promise<void> {
    const now = this.now();

    const activeRows = await db.select().from(audioTable).where(eq(audioTable.status, "recording"));
    for (const row of activeRows) {
      const uploadPath = this.uploadFilePath(row.id);
      let stagingExists = false;
      let stagingMtime: Date | null = null;
      try {
        const st = await fs.stat(uploadPath);
        stagingExists = true;
        stagingMtime = st.mtime;
      } catch {
        stagingExists = await fs
          .stat(this.stagingDir(row.id))
          .then(() => true)
          .catch(() => false);
      }

      const action = classifyActiveRecording({
        now,
        startedAt: row.startedAt,
        stagingExists,
        stagingMtime,
      });
      if (action.type === "stop") {
        this.logger.log(
          `[recording-service] sweep stopping ${row.id} (reason=${action.failureReason}, partial=${action.partial})`,
        );
        await this.stopRecording({
          audioId: row.id,
          partial: action.partial,
          failureReason: action.failureReason,
        });
      }
    }

    const processingRows = await db
      .select()
      .from(audioTable)
      .where(eq(audioTable.status, "processing"));
    for (const row of processingRows) {
      const stuck = isStuckProcessing({
        now,
        updatedAt: row.updatedAt,
        hasFinalizeLock: finalizeLocks.has(row.id),
      });
      if (stuck) {
        this.logger.log(`[recording-service] sweep re-running finalize for stuck ${row.id}`);
        this.finalize(row.id).catch((err) => {
          this.logger.error(`[recording-service] re-finalize failed for ${row.id}:`, err);
          this.obs
            .captureError({
              event: "recording.finalize_failed",
              severity: "error",
              error: err,
              groupId: row.groupId,
              meetingId: row.meetingId,
              audioId: row.id,
              context: { trigger: "sweep_stuck_reentry" },
            })
            .catch(() => {});
        });
      }
    }

    try {
      await this.pruneTerminalStagingDirs();
    } catch (err) {
      // Best-effort self-heal, not core sweep duty — a failure here must not
      // stop the cadence watchdog/2h-cap/stuck-processing checks above.
      this.logger.error("[recording-service] pruneTerminalStagingDirs failed:", err);
      this.obs
        .captureError({ event: "recording.staging_prune_failed", severity: "warning", error: err })
        .catch(() => {});
    }
  }

  /**
   * Opportunistic self-heal (Ticket 14 review finding 10): unlike
   * `cleanupOrphanStagingDirs` (age-gated, run only at startup, for dirs with
   * NO corresponding row at all), this runs every sweep tick and reclaims any
   * staging dir whose audioId's row has ALREADY reached a terminal state
   * (`ready`/`failed`). Such a dir can never be needed again — `finalize()`
   * is a no-op for terminal rows (see the early-return at the top of
   * `runFinalize`) — so there's no reason to wait for
   * `ORPHAN_STAGING_MAX_AGE_MS` to age it out. This is the self-healing net
   * for any terminal path whose direct `cleanupStaging()` call itself failed
   * (e.g. a transient EBUSY/EPERM, already captured as a warning at the call
   * site) — it keeps retrying every `SWEEP_INTERVAL_MS` for as long as the
   * process runs, instead of only at the next restart.
   */
  private async pruneTerminalStagingDirs(): Promise<void> {
    let entries: string[];
    try {
      entries = await fs.readdir(this.stagingBase);
    } catch {
      return; // base dir doesn't exist yet — nothing to prune
    }
    if (entries.length === 0) return;

    const candidateIds = entries.slice(0, PRUNE_SCAN_MAX_DIRS);
    const rows = await db
      .select({ id: audioTable.id, status: audioTable.status })
      .from(audioTable)
      .where(inArray(audioTable.id, candidateIds));
    const terminalIds = new Set(
      rows.filter((r) => r.status === "ready" || r.status === "failed").map((r) => r.id),
    );
    if (terminalIds.size === 0) return;

    for (const entry of candidateIds) {
      if (!terminalIds.has(entry)) continue;
      const dirPath = path.join(this.stagingBase, entry);
      await this.cleanupStaging(dirPath);
      this.logger.log(`[recording-service] sweep pruned terminal-state staging dir ${entry}`);
    }
  }

  /**
   * `sweep()`'s heartbeat wrapper — marks the attempt, times the run, and
   * upserts `subsystem_heartbeat` success/failure so app/api/health/route.ts
   * can detect a wedged/dead sweep loop. Kept separate from `sweep()` itself
   * so unit tests calling `service.sweep()` directly stay exactly as before
   * (no heartbeat side effects to account for).
   */
  private async runSweepWithHeartbeat(): Promise<void> {
    await this.obs.markHeartbeatAttempt("recording-sweep");
    const start = this.now().getTime();
    try {
      await this.sweep();
      await this.obs.heartbeat("recording-sweep", {
        ok: true,
        durationMs: this.now().getTime() - start,
      });
    } catch (err) {
      this.logger.error("[recording-service] sweep failed:", err);
      const errorId = await this.obs.captureError({
        event: "recording.sweep_failed",
        severity: "fatal",
        error: err,
      });
      await this.obs.heartbeat("recording-sweep", {
        ok: false,
        durationMs: this.now().getTime() - start,
        errorId,
      });
    }
  }

  /** Run once at boot: salvage/fail dangling rows from before the restart, and age out orphan staging. */
  async startupReconcile(): Promise<void> {
    const now = this.now();

    const recordingRows = await db
      .select()
      .from(audioTable)
      .where(eq(audioTable.status, "recording"));
    for (const row of recordingRows) {
      const stagingPresent = await fs
        .stat(this.stagingDir(row.id))
        .then(() => true)
        .catch(() => false);
      if (stagingPresent) {
        this.logger.log(
          `[recording-service] startupReconcile: salvaging ${row.id} (restart-loss, staging present)`,
        );
        await this.stopRecording({ audioId: row.id, partial: true, failureReason: "restart-loss" });
      } else {
        this.logger.log(
          `[recording-service] startupReconcile: marking ${row.id} failed (restart-loss, no staging)`,
        );
        await this.markFailed(row.id, "restart-loss", { fromStatus: "recording" });
      }
    }

    const processingRows = await db
      .select()
      .from(audioTable)
      .where(eq(audioTable.status, "processing"));
    for (const row of processingRows) {
      this.logger.log(`[recording-service] startupReconcile: re-finalizing ${row.id}`);
      this.finalize(row.id).catch((err) => {
        this.logger.error(
          `[recording-service] startupReconcile finalize failed for ${row.id}:`,
          err,
        );
        this.obs
          .captureError({
            event: "recording.finalize_failed",
            severity: "fatal",
            error: err,
            groupId: row.groupId,
            meetingId: row.meetingId,
            audioId: row.id,
            context: { trigger: "startup_reconcile" },
          })
          .catch(() => {});
      });
    }

    await this.cleanupOrphanStagingDirs(now);
  }

  private async cleanupOrphanStagingDirs(now: Date): Promise<void> {
    let entries: string[];
    try {
      entries = await fs.readdir(this.stagingBase);
    } catch {
      return; // base dir doesn't exist yet — nothing to clean
    }

    const activeRows = await db
      .select({ id: audioTable.id })
      .from(audioTable)
      .where(inArray(audioTable.status, ["recording", "processing"]));
    const activeIds = new Set(activeRows.map((r) => r.id));

    for (const entry of entries) {
      const dirPath = path.join(this.stagingBase, entry);
      try {
        const st = await fs.stat(dirPath);
        if (!st.isDirectory()) continue;
        if (isOrphanStagingDir({ now, dirMtime: st.mtime, isActiveRow: activeIds.has(entry) })) {
          await this.cleanupStaging(dirPath);
          this.logger.log(`[recording-service] removed orphan staging dir ${entry}`);
        }
      } catch {
        // Directory disappeared between readdir and stat — ignore.
      }
    }
  }

  /**
   * "Active" means only `status='recording'` — a row that has moved to
   * `processing` (finalizing) is no longer active: it must not block a new
   * recording from starting (see the narrowed `audio_meeting_active_uq`
   * index in db/schema.ts), it must not be a valid target for `stop`, and it
   * must not appear as "currently recording" in the status broadcast/GET.
   */
  async getActiveRecording(meetingId: string): Promise<AudioRow | null> {
    const [row] = await db
      .select()
      .from(audioTable)
      .where(and(eq(audioTable.meetingId, meetingId), eq(audioTable.status, "recording")))
      .limit(1);
    return row ?? null;
  }
}

export const recordingService = new RecordingService();
