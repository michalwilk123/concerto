// Persistent operational error sink for Next server code (routes, services).
// Server.mjs is a plain node script that can't import this (no drizzle/`db`
// there) — it has its own small equivalent using the same raw `postgres`
// client and the same fingerprint/rate-limit rules; see server.mjs's
// `captureServerError`/`heartbeatSubsystem` for that duplication.
//
// Contract (never violated, by design):
//   - captureError NEVER throws into business logic. Every failure path
//     (bad input, DB down, timeout) is caught internally and only ever
//     produces a single `console.error`.
//   - It ALWAYS logs to console first, regardless of whether persistence
//     succeeds, is coalesced, or is rate-limited.
//   - Secrets (cookies, authorization headers, participant tokens, signed
//     URLs, query strings) are stripped from `context` before it ever
//     reaches the DB.
//
// See codex56_observability.md for the full design this implements.
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { operationalError, subsystemHeartbeat } from "@/db/schema";

export type Severity = "warning" | "error" | "fatal";

export interface CaptureErrorParams {
  /** Stable subsystem name, e.g. "recording-service", "meeting-room-service", "route:recording/start". */
  source: string;
  /** Fixed event name — never interpolate an id or message into this. */
  event: string;
  severity: Severity;
  /** The caught error/exception, if any. Non-Error values are handled too. */
  error?: unknown;
  /** Arbitrary extra detail — secrets are stripped and the whole object is capped at 8KB. */
  context?: Record<string, unknown>;
  groupId?: string | null;
  meetingId?: string | null;
  audioId?: string | null;
  userId?: string | null;
  requestId?: string | null;
  release?: string | null;
}

const FINGERPRINT_COALESCE_MS = 10_000;
const GLOBAL_WINDOW_MS = 60_000;
const GLOBAL_WRITE_CEILING = 60;
const WRITE_DEADLINE_MS = 1_000;
const MESSAGE_MAX_BYTES = 2 * 1024;
const STACK_MAX_BYTES = 8 * 1024;
const CONTEXT_MAX_BYTES = 8 * 1024;

// Process-start marker for subsystem_heartbeat.process_started_at — computed
// once per process (module-level), and re-written on every heartbeat/attempt
// upsert so a restart is visible even though the DB row is a durable
// singleton per subsystem. See app/api/health/route.ts's boot-grace logic.
const PROCESS_STARTED_AT = new Date();

interface FingerprintState {
  lastWriteAt: number;
  suppressedSinceWrite: number;
}

interface RateLimitState {
  windowStart: number;
  writesThisWindow: number;
  rateLimitEventEmittedThisWindow: boolean;
}

// globalThis-guarded, same precedent as recording-service.ts's finalize locks
// and room-store.ts — survives Next dev hot-reload, shared across module
// re-imports within one process.
const globalObs = globalThis as unknown as {
  __obsFingerprintState?: Map<string, FingerprintState>;
  __obsRateLimit?: RateLimitState;
};
const fingerprintState = globalObs.__obsFingerprintState ?? new Map<string, FingerprintState>();
globalObs.__obsFingerprintState = fingerprintState;
const rateLimitState = globalObs.__obsRateLimit ?? {
  windowStart: Date.now(),
  writesThisWindow: 0,
  rateLimitEventEmittedThisWindow: false,
};
globalObs.__obsRateLimit = rateLimitState;

function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`observability write exceeded ${ms}ms deadline`)),
      ms,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function capBytes(input: string, maxBytes: number): string {
  if (Buffer.byteLength(input, "utf8") <= maxBytes) return input;
  let end = Math.min(input.length, maxBytes);
  let sliced = input.slice(0, end);
  while (Buffer.byteLength(sliced, "utf8") > maxBytes && end > 0) {
    end -= 1;
    sliced = input.slice(0, end);
  }
  return `${sliced}…[truncated]`;
}

function extractMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name || "Error";
  if (typeof error === "string") return error;
  if (error == null) return "(no error object provided)";
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function classifyErrorClass(error: unknown): string | null {
  if (error instanceof Error) return error.name || error.constructor?.name || "Error";
  if (error == null) return null;
  return typeof error;
}

/**
 * drizzle-orm 0.45's postgres-js driver wraps DB errors in `DrizzleQueryError`
 * with the raw driver error (carrying `.code`) at `.cause` — walk the chain
 * defensively, same pattern as recording-service.ts's `isUniqueViolation`.
 */
function classifyErrorCode(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; depth < 10 && current && typeof current === "object"; depth++) {
    const e = current as { code?: unknown; cause?: unknown };
    if (typeof e.code === "string" || typeof e.code === "number") return String(e.code);
    current = e.cause;
  }
  return null;
}

function computeFingerprint(
  source: string,
  event: string,
  errorClass: string | null,
  errorCode: string | null,
): string {
  return createHash("sha256")
    .update(`${source}\0${event}\0${errorClass ?? ""}\0${errorCode ?? ""}`)
    .digest("hex");
}

function bucketStartFor(date: Date): Date {
  const bucketMs = 10 * 60 * 1000;
  return new Date(Math.floor(date.getTime() / bucketMs) * bucketMs);
}

// ─── Secret stripping ───────────────────────────────────────────────────────
// Keys that must never reach the DB regardless of value shape.
const SENSITIVE_KEY_RE =
  /cookie|authorization|auth[-_]?token|participant[-_]?token|secret|password|signature|apikey|api[-_]?key/i;

function stripQueryString(value: string): string {
  const qIndex = value.indexOf("?");
  if (qIndex === -1) return value;
  // Only treat it as a URL/path-with-query (avoid mangling arbitrary prose
  // that happens to contain a literal '?').
  if (/^https?:\/\//i.test(value) || value.startsWith("/")) {
    return `${value.slice(0, qIndex)}?[REDACTED]`;
  }
  return value;
}

function redactValue(value: unknown): unknown {
  if (typeof value === "string") return stripQueryString(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (value && typeof value === "object") return redactObject(value as Record<string, unknown>);
  return value;
}

function redactObject(obj: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(obj)) {
    result[key] = SENSITIVE_KEY_RE.test(key) ? "[REDACTED]" : redactValue(val);
  }
  return result;
}

function capContext(context: Record<string, unknown>): Record<string, unknown> {
  let serialized: string;
  try {
    serialized = JSON.stringify(context);
  } catch {
    return { _unserializable: true };
  }
  if (Buffer.byteLength(serialized, "utf8") <= CONTEXT_MAX_BYTES) return context;
  return { _truncated: true, _preview: capBytes(serialized, CONTEXT_MAX_BYTES - 64) };
}

interface UpsertRow {
  source: string;
  event: string;
  severity: Severity;
  fingerprint: string;
  errorClass: string | null;
  errorCode: string | null;
  message: string;
  stack: string | null;
  groupId: string | null;
  meetingId: string | null;
  audioId: string | null;
  userId: string | null;
  requestId: string | null;
  context: Record<string, unknown>;
  release: string | null;
  incrementBy: number;
}

async function upsertRow(row: UpsertRow): Promise<number> {
  const bucketStart = bucketStartFor(new Date());
  const [result] = await db
    .insert(operationalError)
    .values({
      bucketStart,
      severity: row.severity,
      source: row.source,
      event: row.event,
      fingerprint: row.fingerprint,
      errorClass: row.errorClass,
      errorCode: row.errorCode,
      message: row.message,
      stack: row.stack,
      groupId: row.groupId,
      meetingId: row.meetingId,
      audioId: row.audioId,
      userId: row.userId,
      requestId: row.requestId,
      context: row.context,
      occurrenceCount: row.incrementBy,
      release: row.release,
    })
    .onConflictDoUpdate({
      target: [operationalError.fingerprint, operationalError.bucketStart],
      set: {
        lastSeenAt: sql`now()`,
        occurrenceCount: sql`${operationalError.occurrenceCount} + ${row.incrementBy}`,
        message: row.message,
        stack: row.stack,
        context: row.context,
        severity: row.severity,
        // Never clobber a previously-seen id with a later null — the bucket
        // may accumulate occurrences that don't all carry every id.
        groupId: row.groupId ?? sql`${operationalError.groupId}`,
        meetingId: row.meetingId ?? sql`${operationalError.meetingId}`,
        audioId: row.audioId ?? sql`${operationalError.audioId}`,
        userId: row.userId ?? sql`${operationalError.userId}`,
        requestId: row.requestId ?? sql`${operationalError.requestId}`,
        release: row.release ?? sql`${operationalError.release}`,
      },
    })
    .returning({ id: operationalError.id });
  return result.id;
}

/**
 * Persists an operational error, aggregated into a 10-minute bucket per
 * fingerprint. Returns the row id on success (useful to cross-link a
 * heartbeat's `last_error_id`), or `null` when the write was coalesced,
 * rate-limited, or failed. NEVER throws.
 */
export async function captureError(params: CaptureErrorParams): Promise<number | null> {
  const {
    source,
    event,
    severity,
    error,
    context: rawContext,
    groupId = null,
    meetingId = null,
    audioId = null,
    userId = null,
    requestId = null,
    release = null,
  } = params;

  const errorClass = classifyErrorClass(error);
  const errorCode = classifyErrorCode(error);
  const message = capBytes(extractMessage(error), MESSAGE_MAX_BYTES);
  const stack =
    error instanceof Error && error.stack ? capBytes(error.stack, STACK_MAX_BYTES) : null;
  const context = capContext(redactValue(rawContext ?? {}) as Record<string, unknown>);

  // Always log — persistence outcome must never affect console visibility.
  const consoleMethod = severity === "warning" ? console.warn : console.error;
  consoleMethod(`[observability] ${source}/${event} (${severity}): ${message}`);

  try {
    const fingerprint = computeFingerprint(source, event, errorClass, errorCode);
    const now = Date.now();

    const rl = rateLimitState;
    if (now - rl.windowStart >= GLOBAL_WINDOW_MS) {
      rl.windowStart = now;
      rl.writesThisWindow = 0;
      rl.rateLimitEventEmittedThisWindow = false;
      for (const [fingerprint, state] of fingerprintState) {
        if (now - state.lastWriteAt >= GLOBAL_WINDOW_MS) {
          fingerprintState.delete(fingerprint);
        }
      }
    }

    // Per-fingerprint 10s coalesce: suppress the DB write but remember the
    // occurrence so the next write within/after the window folds it in.
    const fpMap = fingerprintState;
    const fpState = fpMap.get(fingerprint);
    if (fpState && now - fpState.lastWriteAt < FINGERPRINT_COALESCE_MS) {
      fpState.suppressedSinceWrite += 1;
      return null;
    }

    if (rl.writesThisWindow >= GLOBAL_WRITE_CEILING) {
      if (!rl.rateLimitEventEmittedThisWindow) {
        rl.rateLimitEventEmittedThisWindow = true;
        rl.writesThisWindow += 1;
        const rateLimitFingerprint = computeFingerprint(
          "observability",
          "observability.rate_limited",
          null,
          null,
        );
        await withDeadline(
          upsertRow({
            source: "observability",
            event: "observability.rate_limited",
            severity: "warning",
            fingerprint: rateLimitFingerprint,
            errorClass: null,
            errorCode: null,
            message: `Rate limit reached (${GLOBAL_WRITE_CEILING}/min); further writes suppressed for the rest of this minute.`,
            stack: null,
            groupId: null,
            meetingId: null,
            audioId: null,
            userId: null,
            requestId: null,
            context: {},
            release: null,
            incrementBy: 1,
          }),
          WRITE_DEADLINE_MS,
        );
      }
      return null;
    }

    const incrementBy = 1 + (fpState?.suppressedSinceWrite ?? 0);
    const id = await withDeadline(
      upsertRow({
        source,
        event,
        severity,
        fingerprint,
        errorClass,
        errorCode,
        message,
        stack,
        groupId,
        meetingId,
        audioId,
        userId,
        requestId,
        context,
        release,
        incrementBy,
      }),
      WRITE_DEADLINE_MS,
    );

    rl.writesThisWindow += 1;
    fpMap.set(fingerprint, { lastWriteAt: now, suppressedSinceWrite: 0 });
    return id;
  } catch (err) {
    // Sink failure: print once, never recurse into captureError itself.
    console.error("[observability] captureError: persistence failed:", err);
    return null;
  }
}

export interface HeartbeatOptions {
  ok: boolean;
  durationMs?: number;
  errorId?: number | null;
}

/** Upserts the outcome of a background-job run. NEVER throws. */
export async function heartbeat(subsystem: string, opts: HeartbeatOptions): Promise<void> {
  const now = new Date();
  try {
    await withDeadline(
      db
        .insert(subsystemHeartbeat)
        .values({
          subsystem,
          processStartedAt: PROCESS_STARTED_AT,
          lastAttemptAt: now,
          lastSuccessAt: opts.ok ? now : null,
          lastFailureAt: opts.ok ? null : now,
          lastDurationMs: opts.durationMs ?? null,
          lastErrorId: opts.ok ? null : (opts.errorId ?? null),
        })
        .onConflictDoUpdate({
          target: subsystemHeartbeat.subsystem,
          set: {
            processStartedAt: PROCESS_STARTED_AT,
            lastAttemptAt: now,
            ...(opts.ok
              ? { lastSuccessAt: now }
              : {
                  lastFailureAt: now,
                  lastErrorId: opts.errorId ?? sql`${subsystemHeartbeat.lastErrorId}`,
                }),
            lastDurationMs: opts.durationMs ?? null,
          },
        }),
      WRITE_DEADLINE_MS,
    );
  } catch (err) {
    console.error(`[observability] heartbeat(${subsystem}) failed:`, err);
  }
}

/**
 * Marks that a background-job run has *started*, ahead of knowing its
 * outcome — lets app/api/health/route.ts tell "the loop is wedged mid-run"
 * apart from "the loop hasn't ticked at all" in principle, though the health
 * check itself currently only keys off `last_success_at`. Not part of the
 * `heartbeat()` signature above so that stays exactly the two-state
 * (ok/not-ok) shape callers expect. NEVER throws.
 */
export async function markHeartbeatAttempt(subsystem: string): Promise<void> {
  const now = new Date();
  try {
    await withDeadline(
      db
        .insert(subsystemHeartbeat)
        .values({ subsystem, processStartedAt: PROCESS_STARTED_AT, lastAttemptAt: now })
        .onConflictDoUpdate({
          target: subsystemHeartbeat.subsystem,
          set: { processStartedAt: PROCESS_STARTED_AT, lastAttemptAt: now },
        }),
      WRITE_DEADLINE_MS,
    );
  } catch (err) {
    console.error(`[observability] markHeartbeatAttempt(${subsystem}) failed:`, err);
  }
}
