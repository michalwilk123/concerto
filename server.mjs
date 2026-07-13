import { createHash } from "node:crypto";
import { createWriteStream, promises as fsp } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { createHMAC } from "@better-auth/utils/hmac";
import { DataStore, ERRORS, Server as TusServer, Upload } from "@tus/server";
import next from "next";
import postgres from "postgres";
import { WebSocketServer } from "ws";
import { audioUploadLocationOptions } from "./lib/audio-recorder/tus-server-config.mjs";
import { verifyParticipantToken } from "./lib/participant-token.mjs";

const dev = process.env.NODE_ENV !== "production";
const host = process.env.HOST || "127.0.0.1";
const port = Number(process.env.PORT || 3000);
const chatPath = "/ws/chat";
const chatChannel = "chat_messages";
const heartbeatMs = 30_000;
const metricsLogMs = 60_000;
const maxPayloadBytes = 8 * 1024;
const maxConnectionsPerIp = Number(process.env.CHAT_WS_MAX_CONNECTIONS_PER_IP || 8);

// ─── Audio recorder tus endpoint (Ticket 14 / Phase 2b-2) ───────────────────
// Mounted before `handle(req, res)` for this exact path prefix — consumed
// fully here, never forwarded to Next. Staging layout is a pinned contract
// shared with lib/services/recording-service.ts's finalize pipeline: the
// growing byte file MUST live at `<base>/<audioId>/upload` (recording-service
// watches that file's mtime for the recorder-death watchdog), so the base
// dir env var/default below must match `defaultStagingBaseDir()` exactly.
const audioUploadPath = "/api/audio-upload";
const audioUploadMaxBytes = 500 * 1024 * 1024; // ~500 MB per clip, generous for a 2h opus recording
const audioStagingBaseDir =
  process.env.AUDIO_STAGING_DIR || path.join(os.tmpdir(), "concerto-audio-staging");
let recorderDiagnosticSequence = 0;

function recorderDiagnostic(event, context = {}) {
  console.log(
    `[RECORDER-DIAG] ${JSON.stringify({
      version: 1,
      timestamp: new Date().toISOString(),
      sequence: ++recorderDiagnosticSequence,
      side: "server",
      event,
      pid: process.pid,
      ...context,
    })}`,
  );
}

// ─── Staging capacity guard (Ticket 14 review finding 10) ───────────────────
// The 500 MB `audioUploadMaxBytes` cap above only bounds a *single* upload.
// Nothing previously stopped many concurrent/failed recordings from filling
// the whole staging filesystem (which on a VPS is very likely the same
// filesystem as `/tmp` and/or the app's own disk) — repeated R2-upload
// failures retain their staging dir (see recording-service.ts's cleanup
// fixes) and long concurrent recordings each stream well beyond the per-file
// cap over time. Two independent, tunable gates, both checked only at NEW
// upload *creation* (never against an already-in-progress upload — see
// onUploadCreate below):
//   - AUDIO_STAGING_MIN_FREE_BYTES: floor on bytes free on the staging
//     filesystem (statfs-based; see checkStagingCapacity).
//   - AUDIO_STAGING_MAX_AGGREGATE_BYTES: ceiling on the staging root's own
//     total size (independent of the host filesystem's other consumers).
const AUDIO_STAGING_MIN_FREE_BYTES = Number(
  process.env.AUDIO_STAGING_MIN_FREE_BYTES || 2 * 1024 * 1024 * 1024, // 2 GB
);
const AUDIO_STAGING_MAX_AGGREGATE_BYTES = Number(
  process.env.AUDIO_STAGING_MAX_AGGREGATE_BYTES || 5 * 1024 * 1024 * 1024, // 5 GB
);
const sessionCookieCandidates = [
  "__Secure-better-auth.session_token",
  "__Host-better-auth.session_token",
  "better-auth.session_token",
  "session_token",
  "authjs.session-token",
];

// ─── Observability (server.mjs's raw-`postgres` equivalent of
// lib/observability.ts) ─────────────────────────────────────────────────────
// This file is plain ESM Node and cannot import the drizzle module (see that
// file's header comment for why) — this reimplements the same contract
// against the same `operational_error` table using the raw `postgres` client
// this file already builds in main(): fingerprint = sha256(source+event+
// errorClass+errorCode), 10-minute bucket upsert incrementing
// occurrence_count, secrets stripped from context, message/stack/context
// capped, 10s per-fingerprint coalesce + 60 writes/min/process global
// ceiling (emitting one `observability.rate_limited` row when capped), 1s
// write deadline, and it NEVER throws. A little duplication with
// lib/observability.ts is accepted here — same precedent as
// verifySessionToken/userCanAccessMeeting above, which already re-derive
// TS-side logic in raw SQL for the same "this file can't import drizzle"
// reason.
const OBS_FINGERPRINT_COALESCE_MS = 10_000;
const OBS_GLOBAL_WINDOW_MS = 60_000;
const OBS_GLOBAL_WRITE_CEILING = 60;
const OBS_WRITE_DEADLINE_MS = 1_000;
const OBS_MESSAGE_MAX_BYTES = 2 * 1024;
const OBS_STACK_MAX_BYTES = 8 * 1024;
const OBS_CONTEXT_MAX_BYTES = 8 * 1024;
const obsFingerprintState = new Map();
const obsRateLimit = {
  windowStart: Date.now(),
  writesThisWindow: 0,
  rateLimitEventEmittedThisWindow: false,
};

function obsCapBytes(input, maxBytes) {
  if (Buffer.byteLength(input, "utf8") <= maxBytes) return input;
  let end = Math.min(input.length, maxBytes);
  let sliced = input.slice(0, end);
  while (Buffer.byteLength(sliced, "utf8") > maxBytes && end > 0) {
    end -= 1;
    sliced = input.slice(0, end);
  }
  return `${sliced}…[truncated]`;
}

function obsWithDeadline(promise, ms) {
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

function obsFingerprint(source, event, errorClass, errorCode) {
  return createHash("sha256")
    .update(`${source}\0${event}\0${errorClass ?? ""}\0${errorCode ?? ""}`)
    .digest("hex");
}

function obsBucketStart(date) {
  const bucketMs = 10 * 60 * 1000;
  return new Date(Math.floor(date.getTime() / bucketMs) * bucketMs);
}

function obsExtractMessage(error) {
  if (error instanceof Error) return error.message || error.name || "Error";
  if (typeof error === "string") return error;
  if (error == null) return "(no error object provided)";
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function obsErrorClass(error) {
  if (error instanceof Error) return error.name || error.constructor?.name || "Error";
  if (error == null) return null;
  return typeof error;
}

// Walks `.cause` defensively, same rationale as lib/observability.ts's
// classifyErrorCode (drizzle isn't involved here, but node-postgres errors
// can still be wrapped by callers).
function obsErrorCode(error) {
  let current = error;
  for (let depth = 0; depth < 10 && current && typeof current === "object"; depth++) {
    if (typeof current.code === "string" || typeof current.code === "number")
      return String(current.code);
    current = current.cause;
  }
  return null;
}

const OBS_SENSITIVE_KEY_RE =
  /cookie|authorization|auth[-_]?token|participant[-_]?token|secret|password|signature|apikey|api[-_]?key/i;

function obsStripQueryString(value) {
  const qIndex = value.indexOf("?");
  if (qIndex === -1) return value;
  if (/^https?:\/\//i.test(value) || value.startsWith("/")) {
    return `${value.slice(0, qIndex)}?[REDACTED]`;
  }
  return value;
}

function obsRedact(value) {
  if (typeof value === "string") return obsStripQueryString(value);
  if (Array.isArray(value)) return value.map(obsRedact);
  if (value && typeof value === "object") {
    const result = {};
    for (const [key, val] of Object.entries(value)) {
      result[key] = OBS_SENSITIVE_KEY_RE.test(key) ? "[REDACTED]" : obsRedact(val);
    }
    return result;
  }
  return value;
}

function obsCapContext(context) {
  let serialized;
  try {
    serialized = JSON.stringify(context);
  } catch {
    return { _unserializable: true };
  }
  if (Buffer.byteLength(serialized, "utf8") <= OBS_CONTEXT_MAX_BYTES) return context;
  return { _truncated: true, _preview: obsCapBytes(serialized, OBS_CONTEXT_MAX_BYTES - 64) };
}

async function obsUpsertRow(sql, row) {
  const bucketStart = obsBucketStart(new Date());
  const contextJson = JSON.stringify(row.context ?? {});
  const rows = await sql`
		insert into operational_error (
			bucket_start, severity, source, event, fingerprint, error_class, error_code,
			message, stack, group_id, meeting_id, audio_id, user_id, request_id, context,
			occurrence_count, release
		) values (
			${bucketStart}, ${row.severity}, ${row.source}, ${row.event}, ${row.fingerprint},
			${row.errorClass}, ${row.errorCode}, ${row.message}, ${row.stack}, ${row.groupId},
			${row.meetingId}, ${row.audioId}, ${row.userId}, ${row.requestId}, ${contextJson}::jsonb,
			${row.incrementBy}, ${row.release}
		)
		on conflict (fingerprint, bucket_start) do update set
			last_seen_at = now(),
			occurrence_count = operational_error.occurrence_count + excluded.occurrence_count,
			message = excluded.message,
			stack = excluded.stack,
			context = excluded.context,
			severity = excluded.severity,
			group_id = coalesce(excluded.group_id, operational_error.group_id),
			meeting_id = coalesce(excluded.meeting_id, operational_error.meeting_id),
			audio_id = coalesce(excluded.audio_id, operational_error.audio_id),
			user_id = coalesce(excluded.user_id, operational_error.user_id),
			request_id = coalesce(excluded.request_id, operational_error.request_id),
			release = coalesce(excluded.release, operational_error.release)
		returning id
	`;
  return rows[0]?.id ?? null;
}

/**
 * Persists an operational error the same way lib/observability.ts's
 * `captureError` does, using this file's own raw `postgres` client. Returns
 * the row id on success, or `null` when coalesced/rate-limited/failed.
 * NEVER throws.
 */
async function captureServerError(sql, params) {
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

  const errorClass = obsErrorClass(error);
  const errorCode = obsErrorCode(error);
  const message = obsCapBytes(obsExtractMessage(error), OBS_MESSAGE_MAX_BYTES);
  const stack =
    error instanceof Error && error.stack ? obsCapBytes(error.stack, OBS_STACK_MAX_BYTES) : null;
  const context = obsCapContext(obsRedact(rawContext ?? {}));

  const consoleMethod = severity === "warning" ? console.warn : console.error;
  consoleMethod(`[observability] ${source}/${event} (${severity}): ${message}`);

  try {
    const fingerprint = obsFingerprint(source, event, errorClass, errorCode);
    const now = Date.now();

    if (now - obsRateLimit.windowStart >= OBS_GLOBAL_WINDOW_MS) {
      obsRateLimit.windowStart = now;
      obsRateLimit.writesThisWindow = 0;
      obsRateLimit.rateLimitEventEmittedThisWindow = false;
      for (const [fingerprintKey, state] of obsFingerprintState) {
        if (now - state.lastWriteAt >= OBS_GLOBAL_WINDOW_MS) {
          obsFingerprintState.delete(fingerprintKey);
        }
      }
    }

    const fpState = obsFingerprintState.get(fingerprint);
    if (fpState && now - fpState.lastWriteAt < OBS_FINGERPRINT_COALESCE_MS) {
      fpState.suppressedSinceWrite += 1;
      return null;
    }

    if (obsRateLimit.writesThisWindow >= OBS_GLOBAL_WRITE_CEILING) {
      if (!obsRateLimit.rateLimitEventEmittedThisWindow) {
        obsRateLimit.rateLimitEventEmittedThisWindow = true;
        obsRateLimit.writesThisWindow += 1;
        const rateLimitFingerprint = obsFingerprint(
          "observability",
          "observability.rate_limited",
          null,
          null,
        );
        await obsWithDeadline(
          obsUpsertRow(sql, {
            source: "observability",
            event: "observability.rate_limited",
            severity: "warning",
            fingerprint: rateLimitFingerprint,
            errorClass: null,
            errorCode: null,
            message: `Rate limit reached (${OBS_GLOBAL_WRITE_CEILING}/min); further writes suppressed for the rest of this minute.`,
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
          OBS_WRITE_DEADLINE_MS,
        );
      }
      return null;
    }

    const incrementBy = 1 + (fpState?.suppressedSinceWrite ?? 0);
    const id = await obsWithDeadline(
      obsUpsertRow(sql, {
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
      OBS_WRITE_DEADLINE_MS,
    );

    obsRateLimit.writesThisWindow += 1;
    obsFingerprintState.set(fingerprint, { lastWriteAt: now, suppressedSinceWrite: 0 });
    return id;
  } catch (err) {
    console.error("[observability] captureServerError: persistence failed:", err);
    return null;
  }
}

function normalizeOrigin(value) {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function getAllowedOrigins() {
  const configuredOrigins = (process.env.TRUSTED_ORIGINS || "")
    .split(",")
    .map((origin) => normalizeOrigin(origin.trim()))
    .filter(Boolean);

  const authUrlOrigin = normalizeOrigin(process.env.BETTER_AUTH_URL || "");
  const localDevOrigins =
    process.env.NODE_ENV !== "production" ? ["http://localhost:3000", "http://127.0.0.1:3000"] : [];

  return new Set([authUrlOrigin, ...configuredOrigins, ...localDevOrigins].filter(Boolean));
}

const allowedOrigins = getAllowedOrigins();

const app = next({ dev, hostname: host, port });
const handle = app.getRequestHandler();

const clients = new Set();
const connectionsByIp = new Map();
const metrics = {
  upgradeRequests: 0,
  acceptedConnections: 0,
  rejectedUnauthorized: 0,
  rejectedIpLimit: 0,
  closedHeartbeat: 0,
  closedServerShutdown: 0,
  notifyEvents: 0,
  broadcastMessages: 0,
  // Guest (participant-token) websocket access — see resolveSocketAuth().
  guestConnections: 0,
  guestJoinMismatch: 0,
  // FIX B: guest token valid but no longer a live room participant (left/
  // kicked/meeting over) — see isGuestParticipantPresent().
  guestPresenceDenied: 0,
  // FIX A: signed-in socket denied access to a specific meeting's room on
  // `join` — see userCanAccessMeeting().
  sessionJoinDenied: 0,
  // tus audio-upload endpoint — see createTusServer().
  tusUploadsCreated: 0,
  tusPatchesReceived: 0,
  tusBytesReceived: 0,
  tusAuthRejections: 0,
  // Staging capacity guard (see checkStagingCapacity) — new-upload creations
  // rejected because the staging filesystem/aggregate ceiling was exceeded.
  tusCapacityRejections: 0,
};

function logEvent(event, fields = {}) {
  console.log(
    JSON.stringify({
      level: "info",
      scope: "chat-ws",
      event,
      ts: new Date().toISOString(),
      ...fields,
    }),
  );
}

function broadcast(sql, payload) {
  let meetingId = null;
  try {
    const parsed = JSON.parse(payload);
    meetingId = parsed.meetingId ?? null;
  } catch {
    // ignore parse errors
  }
  for (const client of clients) {
    if (client.readyState !== client.OPEN) continue;
    // Room-scoped delivery: a room message goes only to sockets joined to that
    // room. Sockets with no room joined (idle persistent connections) receive
    // nothing until they send a `join`.
    if (meetingId && client.meetingId !== meetingId) continue;
    try {
      client.send(payload);
    } catch (err) {
      // Notification delivery can fail invisibly otherwise — media-ready/
      // recording-status pushes are the highest-value case (captureServerError's
      // own rate limiting keeps a bad connection from flooding the sink).
      captureServerError(sql, {
        source: "server.mjs",
        event: "server.fanout_send_failed",
        severity: "warning",
        error: err,
        meetingId,
      }).catch(() => {});
    }
  }
}

function parseCookies(header) {
  const cookies = new Map();
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    const key = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    try {
      cookies.set(key, decodeURIComponent(value));
    } catch {
      cookies.set(key, value);
    }
  }
  return cookies;
}

function getSessionToken(cookieHeader) {
  if (!cookieHeader) return null;
  const cookies = parseCookies(cookieHeader);
  for (const candidate of sessionCookieCandidates) {
    const value = cookies.get(candidate);
    if (value) return value;
  }
  return null;
}

function hasAllowedOrigin(originHeader) {
  if (allowedOrigins.size === 0 || !originHeader) return true;
  try {
    return allowedOrigins.has(new URL(originHeader).origin);
  } catch {
    return false;
  }
}

function getClientIp(request) {
  const forwarded = request.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.length > 0) {
    return forwarded.split(",")[0].trim();
  }
  if (Array.isArray(forwarded) && forwarded[0]) {
    return forwarded[0].split(",")[0].trim();
  }
  return request.socket.remoteAddress || "unknown";
}

function incrementIpConnection(ip) {
  const current = connectionsByIp.get(ip) || 0;
  if (current >= maxConnectionsPerIp) return false;
  connectionsByIp.set(ip, current + 1);
  return true;
}

function decrementIpConnection(ip) {
  const current = connectionsByIp.get(ip) || 0;
  if (current <= 1) {
    connectionsByIp.delete(ip);
    return;
  }
  connectionsByIp.set(ip, current - 1);
}

function releaseWsIp(ws) {
  if (!ws.clientIp || ws.ipReleased) return;
  decrementIpConnection(ws.clientIp);
  ws.ipReleased = true;
}

// Verifies a signed session token ("token.hmac_signature") against
// better-auth's own signing scheme, then looks the unsigned token up in the
// `session` table. Returns the session's user id on success, or null.
// Shared by both the chat-ws cookie/query-token auth in `resolveSocketAuth`
// (which now also needs the user id — see FIX A's `userCanAccessMeeting`)
// and the tus audio-upload endpoint's `onIncomingRequest` (which needs the
// user id for the started_by_id check).
async function verifySessionToken(sql, rawToken) {
  // Signed format: "token.hmac_signature" — unsign before DB lookup
  const dotIndex = rawToken.lastIndexOf(".");
  if (dotIndex < 0) return null;
  const token = rawToken.slice(0, dotIndex);
  const signature = rawToken.slice(dotIndex + 1);

  const secret = process.env.BETTER_AUTH_SECRET;
  const hmac = createHMAC("SHA-256", "base64urlnopad");
  const valid = await hmac.verify(secret, token, signature);
  if (!valid) return null;

  const authenticated = await sql`
		select s.user_id
		from session s
		join "user" u on u.id = s.user_id
		where s.token = ${token}
		and s.expires_at > now()
		and coalesce(u.banned, false) = false
		limit 1
	`;

  return authenticated.length > 0 ? authenticated[0].user_id : null;
}

// Resolves websocket upgrade auth to one of three outcomes: a signed-in
// session (unchanged from before, now also carrying the resolved userId —
// see FIX A below, which needs it to check per-meeting access on `join`), a
// mobile query-token session (same), or a guest carrying a signed per-join
// participant token (see lib/participant-token.mjs). Guests are scoped to
// exactly the meetingId embedded in their token; that scope is attached to
// the socket by the caller and re-checked on every `join` message (see wss
// "connection").
async function resolveSocketAuth(sql, request) {
  // Try cookie-based session auth first — byte-for-byte the same check as
  // before for signed-in clients.
  const sessionToken = getSessionToken(request.headers.cookie);
  if (sessionToken) {
    if (!hasAllowedOrigin(request.headers.origin)) {
      return { authorized: false };
    }
    const userId = await verifySessionToken(sql, sessionToken);
    return userId ? { authorized: true, guest: false, userId } : { authorized: false };
  }

  const requestUrl = new URL(request.url || "/", `http://${request.headers.host}`);

  // Fallback: query-param token for mobile clients (skip origin check) —
  // unchanged from before.
  const queryToken = requestUrl.searchParams.get("token");
  if (queryToken) {
    const userId = await verifySessionToken(sql, queryToken);
    return userId ? { authorized: true, guest: false, userId } : { authorized: false };
  }

  // New: guest fallback via a signed, meeting-scoped participant token.
  // Skips the origin check like the mobile query-token path above — it's a
  // bearer credential of its own, not a cookie relying on same-site rules.
  const participantToken = requestUrl.searchParams.get("pt");
  if (participantToken) {
    const payload = verifyParticipantToken(participantToken);
    if (payload) {
      return {
        authorized: true,
        guest: true,
        meetingId: payload.meetingId,
        participantId: payload.participantId,
        participantName: payload.participantName,
      };
    }
  }

  return { authorized: false };
}

// ─── FIX A: session-socket join scoping ─────────────────────────────────────
// A signed-in (non-guest) socket authenticates once at upgrade time, but that
// only proves "this is some valid user" — not that this user may see this
// particular meeting's chat/recording broadcasts. Re-derives the same
// policy-dependent gate `lib/meeting-read-auth.ts`'s session path uses (which
// itself composes `requireAuth`/`requireGroupMember`/`requireMeetingAssignedAccess`
// from lib/auth-helpers.ts + lib/api-helpers.ts), in raw SQL since this plain
// ESM file doesn't import the drizzle/TS stack (same rationale as
// `verifySessionToken` above). Table/column names mirror db/schema.ts
// (`meeting.group_id`/`access_policy`, `group_member.group_id`/`user_id`/`role`,
// `meeting_participant.meeting_id`/`user_id`, `user.role`).
//
// Policy semantics (must stay in lockstep with meeting-read-auth.ts):
//   - 'link':      any authenticated user may participate.
//   - 'signed_in': group member (global admin always bypasses).
//   - 'assigned':  group member AND has a meeting_participant row, EXCEPT
//                  group teachers and global admins bypass the assignment
//                  check — this mirrors `determineRole`/
//                  `requireMeetingAssignedAccess` in lib/api-helpers.ts,
//                  which treat `group_member.role = 'teacher'` the same as
//                  global admin, not just admin alone.
async function userCanAccessMeeting(sql, userId, meetingId) {
  const rows = await sql`
		select
			m.access_policy as "accessPolicy",
			exists (select 1 from "user" u where u.id = ${userId} and u.role = 'admin') as "isAdmin",
			gm.role as "groupRole",
			exists (
				select 1 from meeting_participant mp
				where mp.meeting_id = ${meetingId} and mp.user_id = ${userId}
			) as "isAssigned"
		from meeting m
		left join group_member gm
			on gm.group_id = m.group_id and gm.user_id = ${userId}
		where m.id = ${meetingId}
		limit 1
	`;
  const row = rows[0];
  if (!row) return false;

  // Global admin bypasses every policy.
  if (row.isAdmin) return true;

  // 'link' admits any authenticated user, member or not.
  if (row.accessPolicy === "link") return true;

  // Everything else requires group membership.
  const isGroupMember = row.groupRole != null;
  if (!isGroupMember) return false;

  if (row.accessPolicy === "assigned") {
    return row.groupRole === "teacher" || row.isAssigned;
  }

  // 'signed_in' (and any other/unknown policy, matching the DB default).
  return true;
}

// ─── FIX B: guest live-presence bridge ──────────────────────────────────────
// lib/room-store.ts deliberately keeps its Room map on `globalThis.__rooms`
// (its own comment: "survive Next.js dev hot-reloads" — i.e. it must be
// reachable independent of which module instance is currently loaded).
// server.mjs is the process entrypoint that calls Next's in-process request
// handler (`app.getRequestHandler()`/`app.getUpgradeHandler()`) — there is no
// separate worker/subprocess for API routes here, so this file and every
// app/api/** route share the exact same Node process and therefore the exact
// same globalThis. Reading `__rooms` here observes the live room state the
// API routes (join/kick/leave/webhook) mutate, without importing the TS
// module into this plain ESM file. Deliberately read-only and defensive: if
// the shape ever doesn't match (e.g. a future room-store.ts refactor), this
// fails closed (treats the guest as not present) rather than throwing.
function isGuestParticipantPresent(meetingId, participantId, participantName) {
  const globalRooms = globalThis.__rooms;
  if (!(globalRooms instanceof Map)) return false;
  const room = globalRooms.get(meetingId);
  if (!room || !(room.participants instanceof Map)) return false;
  return room.participants.get(participantId)?.participantName === participantName;
}

function rejectUnauthorizedSocket(socket) {
  if (socket.destroyed) return;
  socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
  socket.destroy();
}

function rejectSocketWithStatus(socket, statusLine) {
  if (socket.destroyed) return;
  socket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

// ─── Audio recorder tus DataStore ───────────────────────────────────────────
//
// @tus/server ships no bundled disk store — the reference implementation
// (`@tus/file-store`) is a separate package that stores files flat as
// `<directory>/<id>`, which doesn't match the pinned staging contract this
// server must produce: `<base>/<audioId>/upload` (+ `<base>/<audioId>/upload.json`
// for the metadata sidecar), because lib/services/recording-service.ts's
// finalize pipeline and cadence watchdog read that exact path. Rather than
// add `@tus/file-store` as a second dependency, this is a small,
// self-contained `DataStore` implementation (the abstract class @tus/server
// itself expects — see its `models/DataStore.ts`) purpose-built for that
// layout. `namingFunction` (below) makes the tus "upload id" equal to the
// `audioId` itself, so this store's per-id directory *is* the audioId's
// staging directory; no base64/nested-path id encoding is needed.
class AudioStagingStore extends DataStore {
  constructor(baseDir) {
    super();
    // 'creation' + 'creation-defer-length': the recorder never knows the
    // final byte length up front (MediaRecorder streams indefinitely until
    // the teacher stops it), so tus-js-client is created with
    // `uploadLengthDeferred: true` and never calls declareUploadLength here
    // in practice — but the extension must still be advertised or the
    // deferred-length POST itself would be rejected by tus's own PostHandler.
    this.extensions = ["creation", "creation-defer-length"];
    this.baseDir = baseDir;
  }

  dirFor(id) {
    return path.join(this.baseDir, id);
  }

  dataPathFor(id) {
    return path.join(this.dirFor(id), "upload");
  }

  infoPathFor(id) {
    return path.join(this.dirFor(id), "upload.json");
  }

  async readInfo(id) {
    try {
      return JSON.parse(await fsp.readFile(this.infoPathFor(id), "utf8"));
    } catch {
      return null;
    }
  }

  async writeInfo(id, info) {
    await fsp.writeFile(this.infoPathFor(id), JSON.stringify(info), "utf8");
  }

  /** POST — creates the staging dir + empty data file + info sidecar. */
  async create(upload) {
    recorderDiagnostic("staging.create.started", {
      audioId: upload.id,
      size: upload.size ?? null,
      metadata: upload.metadata ?? null,
      dir: this.dirFor(upload.id),
      dataPath: this.dataPathFor(upload.id),
      infoPath: this.infoPathFor(upload.id),
    });
    await fsp.mkdir(this.dirFor(upload.id), { recursive: true });
    const dataPath = this.dataPathFor(upload.id);

    // Idempotent by design: `upload.id` is always the deterministic
    // `audioId` (see namingFunction), so a retried/duplicate creation POST
    // for the same audioId targets the exact same file. Never truncate
    // bytes that are already staged — pick up the existing offset instead.
    let offset = 0;
    try {
      const stat = await fsp.stat(dataPath);
      offset = stat.size;
    } catch {
      await fsp.writeFile(dataPath, Buffer.alloc(0), { flag: "a" });
    }

    await this.writeInfo(upload.id, {
      id: upload.id,
      size: upload.size,
      offset,
      metadata: upload.metadata ?? null,
      creation_date: upload.creation_date,
    });
    upload.offset = offset;
    recorderDiagnostic("staging.create.finished", {
      audioId: upload.id,
      offset,
      resumedExistingFile: offset > 0,
    });
    return upload;
  }

  /** PATCH — appends the request body starting at `offset`, returns the new offset. */
  async write(readable, id, offset) {
    const startedAt = Date.now();
    recorderDiagnostic("staging.patch.started", {
      audioId: id,
      offset,
      dataPath: this.dataPathFor(id),
    });
    const newOffset = await new Promise((resolve, reject) => {
      const ws = createWriteStream(this.dataPathFor(id), { flags: "r+", start: offset });
      let bytesWritten = 0;
      readable.on("data", (chunk) => {
        bytesWritten += chunk.length;
      });
      readable.on("error", (err) => {
        ws.destroy();
        reject(err);
      });
      ws.on("error", reject);
      ws.on("finish", () => resolve(offset + bytesWritten));
      readable.pipe(ws);
    });

    metrics.tusPatchesReceived += 1;
    metrics.tusBytesReceived += newOffset - offset;

    const info = await this.readInfo(id);
    if (info) {
      await this.writeInfo(id, { ...info, offset: newOffset });
    }

    recorderDiagnostic("staging.patch.finished", {
      audioId: id,
      previousOffset: offset,
      newOffset,
      bytesWritten: newOffset - offset,
      durationMs: Date.now() - startedAt,
    });

    return newOffset;
  }

  /** HEAD (and internally by PATCH) — current known state of the upload. */
  async getUpload(id) {
    const info = await this.readInfo(id);
    if (!info) throw ERRORS.FILE_NOT_FOUND;

    // The data file on disk is the source of truth for offset (mirrors
    // @tus/file-store's own convention) — the info sidecar's offset field is
    // best-effort bookkeeping, not authoritative.
    let offset = info.offset;
    try {
      offset = (await fsp.stat(this.dataPathFor(id))).size;
    } catch {
      // keep the info-file offset as a fallback
    }

    const upload = new Upload({
      id,
      size: info.size,
      offset,
      metadata: info.metadata ?? undefined,
      creation_date: info.creation_date,
    });
    recorderDiagnostic("staging.upload.read", {
      audioId: id,
      offset,
      size: info.size ?? null,
      metadata: info.metadata ?? null,
      dataPath: this.dataPathFor(id),
    });
    return upload;
  }

  /** Called if a client ever declares length after a deferred-length creation. */
  async declareUploadLength(id, uploadLength) {
    recorderDiagnostic("staging.length.declared", { audioId: id, uploadLength });
    const info = await this.readInfo(id);
    if (!info) throw ERRORS.FILE_NOT_FOUND;
    info.size = uploadLength;
    await this.writeInfo(id, info);
  }
}

// ─── Staging capacity guard helpers ──────────────────────────────────────────
//
// Free-space API: `fsp.statfs` (node:fs promises `statfs`), stable in this
// runtime (Node 24 — verified directly: returns `{ bsize, bavail, ... }`,
// the same shape as POSIX `statvfs`). It's been available since Node 18.15/
// 19.6, well below anything this project targets, so no feature-detection
// fallback library is needed — but the call is still wrapped defensively:
// if it ever throws (unsupported platform, exotic filesystem), the free-space
// gate is skipped for that check rather than failing the whole capacity
// check closed — the aggregate-size gate (pure `readdir`/`stat`, no statfs)
// still applies independently.
//
// `dirPath` may not exist yet the very first time a recording ever starts
// (the staging base dir is created lazily by AudioStagingStore.create()) —
// walk up to the nearest existing ancestor so statfs still targets the real
// mount point rather than throwing ENOENT.
async function statfsNearestExisting(dirPath) {
  let current = dirPath;
  for (let i = 0; i < 16; i++) {
    try {
      return await fsp.statfs(current);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        const parent = path.dirname(current);
        if (parent === current) throw err;
        current = parent;
        continue;
      }
      throw err;
    }
  }
  throw new Error(`statfsNearestExisting: no existing ancestor found for ${dirPath}`);
}

// Aggregate size of everything currently staged, in bytes. Shallow-bounded:
// only descends `<base>/<audioId>/*` (never deeper), and caps the number of
// per-id directories it inspects — under the exact disk-pressure scenario
// this guard exists for, an unbounded walk would itself be the next
// pathological cost. A cap means the ceiling can be under-counted in a
// pathological blow-up, but the free-space gate (independent, real disk
// bytes) still catches that case.
const STAGING_AGGREGATE_SCAN_MAX_DIRS = 2_000;

async function getStagingAggregateBytes(baseDir) {
  let entries;
  try {
    entries = await fsp.readdir(baseDir, { withFileTypes: true });
  } catch {
    return 0; // base dir doesn't exist yet -> nothing staged
  }

  let total = 0;
  let scanned = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (scanned >= STAGING_AGGREGATE_SCAN_MAX_DIRS) break;
    scanned += 1;

    const dirPath = path.join(baseDir, entry.name);
    let files;
    try {
      files = await fsp.readdir(dirPath, { withFileTypes: true });
    } catch {
      continue; // removed concurrently — ignore
    }
    for (const file of files) {
      if (!file.isFile()) continue;
      try {
        const st = await fsp.stat(path.join(dirPath, file.name));
        total += st.size;
      } catch {
        // removed concurrently — ignore
      }
    }
  }
  return total;
}

/**
 * Both capacity gates for a NEW upload creation. Never throws — a failure to
 * determine free space degrades to "unknown" (gate skipped, logged once by
 * the caller) rather than blocking every future recording.
 */
async function checkStagingCapacity(baseDir) {
  const aggregateBytes = await getStagingAggregateBytes(baseDir);

  let freeBytes = null;
  let statfsError = null;
  try {
    const stats = await statfsNearestExisting(baseDir);
    freeBytes = stats.bavail * stats.bsize;
  } catch (err) {
    statfsError = err;
  }

  const aggregateExceeded = aggregateBytes >= AUDIO_STAGING_MAX_AGGREGATE_BYTES;
  const freeExceeded = freeBytes !== null && freeBytes < AUDIO_STAGING_MIN_FREE_BYTES;

  return {
    ok: !aggregateExceeded && !freeExceeded,
    aggregateBytes,
    freeBytes,
    statfsError,
  };
}

// Builds the tus `Server` instance mounted at `audioUploadPath`. Every
// method it serves (POST/HEAD/PATCH — OPTIONS is a capability probe with no
// upload access, see below) is authenticated against the same session
// mechanism as the chat websocket, plus per-audioId ownership/state checks
// against the `audio` DB row, mirroring verifySessionToken's raw-`postgres`
// query style rather than importing the TS `db`/drizzle stack into this
// plain ESM file.
function createTusServer(sql) {
  // Hoisted out of the TusServer constructor call (below) so
  // requireActiveRecordingAccess can also read the same store's on-disk
  // creation metadata for the FIX C check — see there.
  const audioStagingStore = new AudioStagingStore(audioStagingBaseDir);

  // Shared by onIncomingRequest (POST/HEAD/PATCH) — resolves the caller's
  // session and, for POST/HEAD/PATCH alike, re-checks that the target
  // `audio` row is still the active recording owned by that session user.
  // Note: @tus/server never invokes `onIncomingRequest` for OPTIONS (see its
  // OptionsHandler) — that's a stateless capability probe (Tus-Version/
  // Tus-Extension/Tus-Max-Size headers only) and exposes nothing about any
  // specific recording, so it's intentionally left unauthenticated.
  async function requireActiveRecordingAccess(req, audioId) {
    recorderDiagnostic("tus.access.started", {
      audioId,
      method: req.method,
      url: req.url,
      headers: Object.fromEntries(req.headers.entries()),
    });
    const cookieHeader = req.headers.get("cookie");
    const sessionToken = cookieHeader ? getSessionToken(cookieHeader) : null;
    if (!sessionToken || !hasAllowedOrigin(req.headers.get("origin"))) {
      metrics.tusAuthRejections += 1;
      recorderDiagnostic("tus.access.rejected", {
        audioId,
        method: req.method,
        reason: !sessionToken ? "missing-session" : "origin-not-allowed",
        origin: req.headers.get("origin"),
        cookieHeader,
      });
      throw { status_code: 401, body: "Unauthorized\n" };
    }

    const userId = await verifySessionToken(sql, sessionToken);
    if (!userId) {
      metrics.tusAuthRejections += 1;
      recorderDiagnostic("tus.access.rejected", {
        audioId,
        method: req.method,
        reason: "invalid-session",
        sessionToken,
      });
      throw { status_code: 401, body: "Unauthorized\n" };
    }

    const rows = await sql`
			select status, started_by_id, recorder_session_id
			from audio
			where id = ${audioId}
			limit 1
		`;
    const row = rows[0];
    if (!row) {
      metrics.tusAuthRejections += 1;
      recorderDiagnostic("tus.access.rejected", {
        audioId,
        method: req.method,
        userId,
        reason: "recording-not-found",
      });
      throw { status_code: 404, body: "Recording not found\n" };
    }
    if (row.status !== "recording") {
      // 410: matches this library's own idiom for "this upload can no longer
      // be resumed" (see its expiration-extension handling) and tells
      // well-behaved tus clients to stop retrying rather than back off and
      // retry (which a 409/5xx would invite).
      metrics.tusAuthRejections += 1;
      recorderDiagnostic("tus.access.rejected", {
        audioId,
        method: req.method,
        userId,
        reason: "recording-not-active",
        status: row.status,
      });
      throw { status_code: 410, body: "Recording is no longer active\n" };
    }
    if (row.started_by_id !== userId) {
      metrics.tusAuthRejections += 1;
      recorderDiagnostic("tus.access.rejected", {
        audioId,
        method: req.method,
        userId,
        reason: "recording-owner-mismatch",
        startedById: row.started_by_id,
      });
      throw { status_code: 403, body: "Not authorized for this recording\n" };
    }

    // FIX C: the checks above only prove "this session belongs to the user
    // who started the recording" — they don't prove this request comes from
    // the *specific recorder tab/session* that owns this upload. Without
    // this, a second tab signed in as the same account (or the same tab
    // reloaded and racing a stale in-flight upload) that merely learns this
    // audioId could append bytes via PATCH, or probe upload state via HEAD.
    // onUploadCreate (below) already bound the upload to a recorderSessionId
    // at POST time and stored it in the tus creation metadata (the
    // AudioStagingStore upload.json sidecar) — re-check that same metadata
    // against the DB row's recorder_session_id on every PATCH/HEAD.
    if (req.method === "PATCH" || req.method === "HEAD") {
      let upload = null;
      try {
        upload = await audioStagingStore.getUpload(audioId);
      } catch {
        upload = null;
      }
      const uploadRecorderSessionId = upload?.metadata?.recorderSessionId;
      if (!uploadRecorderSessionId || uploadRecorderSessionId !== row.recorder_session_id) {
        metrics.tusAuthRejections += 1;
        recorderDiagnostic("tus.access.rejected", {
          audioId,
          method: req.method,
          userId,
          reason: "recorder-session-mismatch",
          uploadRecorderSessionId,
          databaseRecorderSessionId: row.recorder_session_id,
        });
        throw { status_code: 403, body: "Recorder session mismatch\n" };
      }
    }

    // Stash on the request for onUploadCreate (same request lifecycle, POST
    // only) to avoid a second session lookup.
    req.audioUserId = userId;
    recorderDiagnostic("tus.access.allowed", {
      audioId,
      method: req.method,
      userId,
      status: row.status,
      startedById: row.started_by_id,
      recorderSessionId: row.recorder_session_id,
    });
  }

  return new TusServer({
    path: audioUploadPath,
    ...audioUploadLocationOptions,
    datastore: audioStagingStore,
    maxSize: audioUploadMaxBytes,

    // Deterministic id = audioId (see AudioStagingStore's class comment).
    // Reads the client-supplied `audioId` tus metadata field — the actual
    // ownership/state validation happens in onIncomingRequest/onUploadCreate
    // below, not here; this only shapes where bytes land on disk.
    namingFunction(_req, metadata) {
      const audioId = metadata?.audioId;
      if (!audioId || typeof audioId !== "string") {
        throw { status_code: 400, body: "audioId metadata is required\n" };
      }
      return audioId;
    },

    // Invoked before every POST/HEAD/PATCH (see comment above — not OPTIONS).
    async onIncomingRequest(req, uploadId) {
      await requireActiveRecordingAccess(req, uploadId);
    },

    // POST-only: fires after the Upload object (with metadata) exists but
    // before the store creates anything on disk.
    async onUploadCreate(_req, upload) {
      const audioId = upload.metadata?.audioId;
      const recorderSessionId = upload.metadata?.recorderSessionId;
      recorderDiagnostic("tus.upload.create.started", {
        audioId,
        uploadId: upload.id,
        recorderSessionId,
        metadata: upload.metadata ?? null,
      });
      if (!audioId || !recorderSessionId) {
        metrics.tusAuthRejections += 1;
        throw { status_code: 400, body: "audioId and recorderSessionId metadata are required\n" };
      }
      if (upload.id !== audioId) {
        // Can't happen given namingFunction above; defensive only.
        metrics.tusAuthRejections += 1;
        throw { status_code: 400, body: "audioId/upload id mismatch\n" };
      }

      const rows = await sql`
				select recorder_session_id, upload_id
				from audio
				where id = ${audioId}
				limit 1
			`;
      const row = rows[0];
      // requireActiveRecordingAccess already confirmed the row exists,
      // status='recording', and ownership — re-fetching here only for the
      // fields it didn't need (recorder_session_id, upload_id).
      if (!row || row.recorder_session_id !== recorderSessionId) {
        metrics.tusAuthRejections += 1;
        recorderDiagnostic("tus.upload.create.rejected", {
          audioId,
          uploadId: upload.id,
          reason: "recorder-session-mismatch",
          recorderSessionId,
          databaseRecorderSessionId: row?.recorder_session_id ?? null,
        });
        throw { status_code: 403, body: "Recorder session mismatch\n" };
      }

      // One active upload per audioId. Because the id is always the
      // deterministic audioId, "a second POST for an audioId that already
      // has upload_id set" and "the same upload, resumed" are the same
      // event by construction — there is no way for a genuinely different
      // upload to ever claim this id. So this never rejects on upload_id
      // alone; AudioStagingStore.create() is what makes that safe (it never
      // truncates existing bytes). Only a foreign/mismatched
      // recorderSessionId (checked above) is treated as a real conflict.
      if (!row.upload_id) {
        // Staging capacity guard (Ticket 14 review finding 10): gate ONLY
        // here, on the very first POST that will actually claim a fresh
        // staging directory for this audioId — `row.upload_id` being null is
        // exactly that "genuinely new" signal. A retried/resumed POST for an
        // already-claimed audioId (row.upload_id already set) skips this
        // check entirely, so an in-progress recording is never killed by a
        // capacity dip that appeared after it started.
        const capacity = await checkStagingCapacity(audioStagingBaseDir);
        recorderDiagnostic("tus.capacity.checked", {
          audioId,
          ok: capacity.ok,
          aggregateBytes: capacity.aggregateBytes,
          freeBytes: capacity.freeBytes,
          statfsError: capacity.statfsError
            ? { name: capacity.statfsError.name, message: capacity.statfsError.message }
            : null,
          minFreeBytes: AUDIO_STAGING_MIN_FREE_BYTES,
          maxAggregateBytes: AUDIO_STAGING_MAX_AGGREGATE_BYTES,
        });
        if (capacity.statfsError) {
          captureServerError(sql, {
            source: "server.mjs",
            event: "tus.statfs_unavailable",
            severity: "warning",
            error: capacity.statfsError,
            context: { baseDir: audioStagingBaseDir },
          }).catch(() => {});
        }
        if (!capacity.ok) {
          metrics.tusCapacityRejections += 1;
          await captureServerError(sql, {
            source: "server.mjs",
            event: "tus.staging_capacity_exceeded",
            severity: "error",
            audioId,
            context: {
              freeBytes: capacity.freeBytes,
              aggregateBytes: capacity.aggregateBytes,
              minFreeBytes: AUDIO_STAGING_MIN_FREE_BYTES,
              maxAggregateBytes: AUDIO_STAGING_MAX_AGGREGATE_BYTES,
            },
          });
          // 507 Insufficient Storage: the clearest available HTTP semantics
          // for "the server has no room for this new upload" — distinct from
          // the 401/403/404/410 auth/ownership errors above so a well-behaved
          // client can tell "you can't record" apart from "storage is full,
          // try again shortly" and fail the recording start fast and
          // visibly instead of writing bytes toward a disk that's about to
          // fill.
          throw {
            status_code: 507,
            body: "Server storage capacity exceeded; please try again later\n",
          };
        }
        await sql`update audio set upload_id = ${upload.id}, updated_at = now() where id = ${audioId}`;
        recorderDiagnostic("tus.upload.claimed", {
          audioId,
          uploadId: upload.id,
          recorderSessionId,
        });
      }

      metrics.tusUploadsCreated += 1;
      recorderDiagnostic("tus.upload.create.allowed", {
        audioId,
        uploadId: upload.id,
        recorderSessionId,
        resumedClaim: Boolean(row.upload_id),
      });
      return {};
    },
  });
}

async function main() {
  await app.prepare();
  const upgradeHandler = app.getUpgradeHandler();

  const sql = postgres(process.env.DATABASE_URL, { max: 1 });
  const tusServer = createTusServer(sql);

  const server = createServer((req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host}`);
    const isAudioUpload =
      url.pathname === audioUploadPath || url.pathname.startsWith(`${audioUploadPath}/`);

    if (isAudioUpload) {
      const requestStartedAt = Date.now();
      recorderDiagnostic("tus.request.received", {
        method: req.method,
        url: req.url,
        httpVersion: req.httpVersion,
        remoteAddress: req.socket.remoteAddress,
        headers: req.headers,
        rawHeaders: req.rawHeaders,
      });
      res.once("finish", () => {
        recorderDiagnostic("tus.request.finished", {
          method: req.method,
          url: req.url,
          statusCode: res.statusCode,
          responseHeaders: res.getHeaders(),
          durationMs: Date.now() - requestStartedAt,
        });
      });
      // Termination extension is deliberately unsupported — recordings are
      // never client-terminated, only stopped via /api/room/recording/stop
      // — so DELETE is rejected here, before ever reaching the tus Server
      // (it never even sees the request).
      if (req.method === "DELETE") {
        res.writeHead(405, { "Content-Type": "text/plain", Allow: "POST, HEAD, PATCH, OPTIONS" });
        res.end("Method Not Allowed\n");
        return;
      }
      tusServer.handle(req, res).catch((err) => {
        console.error("[audio-upload] tus handler error:", err);
        captureServerError(sql, {
          source: "server.mjs",
          event: "tus.handler_failed",
          severity: "error",
          error: err,
          context: { method: req.method, url: req.url },
        }).catch(() => {});
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "text/plain" });
        }
        res.end("Internal Server Error\n");
      });
      return;
    }

    handle(req, res);
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: maxPayloadBytes });

  wss.on("connection", (ws) => {
    ws.isAlive = true;
    ws.ipReleased = false;
    ws.meetingId = null;
    // FIX A: meetingIds this session socket has already been verified
    // against, so a socket re-joining the same meeting (reconnect logic,
    // switching tabs back and forth) doesn't re-query on every join.
    // Guests never populate/consult this — they're scoped entirely by
    // ws.guestMeetingId plus the live-presence check (FIX B).
    ws.authorizedMeetingIds = new Set();
    clients.add(ws);
    metrics.acceptedConnections += 1;
    if (ws.isGuest) {
      metrics.guestConnections += 1;
    }
    ws.on("pong", () => {
      ws.isAlive = true;
    });
    ws.on("message", async (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        // ignore malformed messages
        return;
      }

      // A single persistent socket switches rooms over its lifetime: `join`
      // subscribes it to a meeting, `leave` unsubscribes (so it stops
      // receiving that room's messages without closing the connection).
      if (msg.type === "join" && typeof msg.meetingId === "string") {
        if (ws.isGuest) {
          // Guests authenticated via a participant token (see
          // resolveSocketAuth) may only ever join the single meeting their
          // token was scoped to — a mismatch is a protocol violation (stale
          // token reused against a different meeting, or a client bug/probe),
          // so the socket is closed rather than silently ignored.
          if (msg.meetingId !== ws.guestMeetingId) {
            metrics.guestJoinMismatch += 1;
            ws.close(1008, "Guest token meeting mismatch");
            return;
          }
          // FIX B: the token can still be cryptographically valid for up to
          // 12h after this guest left/was kicked, or after the meeting ended
          // entirely — require live presence in the in-memory room on every
          // join, same rule as the guest GET paths (lib/meeting-read-auth.ts).
          if (
            !isGuestParticipantPresent(
              ws.guestMeetingId,
              ws.guestParticipantId,
              ws.guestParticipantName,
            )
          ) {
            metrics.guestPresenceDenied += 1;
            ws.close(1008, "Guest is no longer present in this meeting");
            return;
          }
          ws.meetingId = msg.meetingId;
          return;
        }

        // FIX A: signed-in socket — verify group-membership/admin access to
        // this specific meeting before subscribing, same close semantics as
        // the guest mismatch case above (never silently ignored).
        if (!ws.authorizedMeetingIds.has(msg.meetingId)) {
          const allowed = await userCanAccessMeeting(sql, ws.userId, msg.meetingId);
          if (!allowed) {
            metrics.sessionJoinDenied += 1;
            ws.close(1008, "Not authorized for this meeting");
            return;
          }
          ws.authorizedMeetingIds.add(msg.meetingId);
        }
        ws.meetingId = msg.meetingId;
      } else if (msg.type === "leave") {
        ws.meetingId = null;
      }
    });
    ws.on("close", () => {
      clients.delete(ws);
      releaseWsIp(ws);
    });
    ws.on("error", (err) => {
      clients.delete(ws);
      releaseWsIp(ws);
      // Sampled implicitly by captureServerError's own per-fingerprint
      // coalesce + global ceiling — a burst of identical socket errors (e.g.
      // one flaky client reconnecting in a loop) collapses to one row.
      captureServerError(sql, {
        source: "server.mjs",
        event: "server.socket_error",
        severity: "warning",
        error: err,
        meetingId: ws.meetingId ?? null,
      }).catch(() => {});
    });
  });

  const heartbeatInterval = setInterval(() => {
    for (const ws of clients) {
      if (ws.isAlive === false) {
        clients.delete(ws);
        metrics.closedHeartbeat += 1;
        releaseWsIp(ws);
        ws.close(1001, "Heartbeat timeout");
        setTimeout(() => {
          if (ws.readyState !== ws.CLOSED) {
            ws.terminate();
          }
        }, 1_000);
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, heartbeatMs);

  // Cumulative counters reset on restart (see the metrics object's own
  // history), so this is a per-window *delta* threshold, not a total.
  let lastTusAuthRejections = 0;
  const TUS_AUTH_REJECTION_STORM_THRESHOLD = 20;

  const metricsInterval = setInterval(() => {
    logEvent("metrics", {
      activeClients: clients.size,
      uniqueClientIps: connectionsByIp.size,
      ...metrics,
    });

    const rejectionsThisWindow = metrics.tusAuthRejections - lastTusAuthRejections;
    if (rejectionsThisWindow >= TUS_AUTH_REJECTION_STORM_THRESHOLD) {
      // Aggregated, not per-rejection — an auth/410/403 storm shouldn't
      // produce one row per request, just visibility that it's happening.
      captureServerError(sql, {
        source: "server.mjs",
        event: "tus.auth_rejection_storm",
        severity: "warning",
        context: { rejectionsThisWindow, windowMs: metricsLogMs },
      }).catch(() => {});
    }
    lastTusAuthRejections = metrics.tusAuthRejections;
  }, metricsLogMs);

  // Retention is operational housekeeping, not product-row cleanup: keep
  // unresolved incidents for at most 90 days and resolved history for 30.
  // Run once at boot and daily; failure is itself persisted by the same
  // never-throw sink and does not stop the application.
  const pruneOperationalErrors = async () => {
    try {
      await sql`
			delete from operational_error
			where (resolved_at is not null and resolved_at < now() - interval '30 days')
			   or last_seen_at < now() - interval '90 days'
		`;
    } catch (error) {
      await captureServerError(sql, {
        source: "observability",
        event: "observability.prune_failed",
        severity: "warning",
        error,
      });
    }
  };
  void pruneOperationalErrors();
  const observabilityPruneInterval = setInterval(
    () => void pruneOperationalErrors(),
    24 * 60 * 60 * 1000,
  );

  server.on("upgrade", (request, socket, head) => {
    void (async () => {
      let reservedIp = null;
      try {
        metrics.upgradeRequests += 1;
        const requestUrl = new URL(request.url || "/", `http://${request.headers.host}`);
        if (requestUrl.pathname !== chatPath) {
          upgradeHandler(request, socket, head);
          return;
        }

        const clientIp = getClientIp(request);
        if (!incrementIpConnection(clientIp)) {
          metrics.rejectedIpLimit += 1;
          rejectSocketWithStatus(socket, "429 Too Many Requests");
          return;
        }
        reservedIp = clientIp;

        const auth = await resolveSocketAuth(sql, request);
        if (!auth.authorized) {
          decrementIpConnection(clientIp);
          reservedIp = null;
          metrics.rejectedUnauthorized += 1;
          rejectUnauthorizedSocket(socket);
          return;
        }
        if (socket.destroyed) {
          decrementIpConnection(clientIp);
          reservedIp = null;
          return;
        }

        wss.handleUpgrade(request, socket, head, (ws) => {
          ws.clientIp = clientIp;
          ws.isGuest = auth.guest === true;
          ws.guestMeetingId = auth.guest ? auth.meetingId : null;
          ws.guestParticipantId = auth.guest ? auth.participantId : null;
          ws.guestParticipantName = auth.guest ? auth.participantName : null;
          ws.userId = auth.guest ? null : auth.userId;
          wss.emit("connection", ws, request);
        });
        reservedIp = null;
      } catch (err) {
        if (reservedIp) {
          decrementIpConnection(reservedIp);
        }
        captureServerError(sql, {
          source: "server.mjs",
          event: "server.upgrade_failed",
          severity: "error",
          error: err,
        }).catch(() => {});
        socket.destroy();
      }
    })();
  });

  await sql.listen(chatChannel, (payload) => {
    metrics.notifyEvents += 1;
    if (typeof payload === "string" && payload.length > 0) {
      metrics.broadcastMessages += 1;
      broadcast(sql, payload);
    }
  });

  const shutdown = async () => {
    clearInterval(heartbeatInterval);
    clearInterval(metricsInterval);
    clearInterval(observabilityPruneInterval);
    await sql.end();
    for (const ws of clients) {
      metrics.closedServerShutdown += 1;
      ws.close(1001, "Server shutting down");
    }
    wss.close();
    server.close(() => process.exit(0));
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  server.listen(port, host, () => {
    console.log(`> Ready on http://${host}:${port}`);
  });
}

main().catch((error) => {
  console.error("Failed to start application server", error);
  // Best-effort persistence of the boot failure before exiting — the `main()`-
  // scoped `sql` client may not exist yet (failure could be before it's
  // constructed), so this opens its own short-lived one. captureServerError's
  // internal 1s write deadline bounds how long this can delay the exit.
  try {
    const bootSql = postgres(process.env.DATABASE_URL, { max: 1 });
    captureServerError(bootSql, {
      source: "server.mjs",
      event: "server.boot_failed",
      severity: "fatal",
      error,
    })
      .catch(() => {})
      .finally(() => {
        bootSql.end({ timeout: 1 }).catch(() => {});
        process.exit(1);
      });
  } catch {
    process.exit(1);
  }
});
