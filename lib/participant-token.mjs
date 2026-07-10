// Signed per-join "participant token" — proves the bearer is participant
// <participantName> in meeting <meetingId> for the duration of one join.
// Session users get real auth (better-auth cookie); guests (no session) get
// this instead so in-meeting sub-resources (recording status/list, clip
// URLs, the chat/recording websocket) can tell "guest of meeting X" apart
// from "any anonymous stranger with a matching display name".
//
// Plain ESM (.mjs) on purpose: `server.mjs` (plain Node, run via `node
// server.mjs`, not bundled/transpiled) will need `verifyParticipantToken`
// too, once the websocket upgrade accepts guest tokens. A `.ts` module can't
// be imported by that file, so the verify (and create, for symmetry) logic
// lives here where both the Next.js route handlers (via allowJs) and
// server.mjs can import it unchanged.
//
// HMAC-SHA256 over a base64url JSON payload, secret shared with better-auth's
// own session-token signing (see server.mjs's `lookupSession`, the only other
// reader of `process.env.BETTER_AUTH_SECRET` in this repo). Format:
//   "<base64url(payload json)>.<base64url(hmac-sha256 signature)>"

import { createHmac, timingSafeEqual } from "node:crypto";

/** Token lifetime: 12 hours (covers a very long class/rehearsal session). */
const TOKEN_TTL_SECONDS = 12 * 60 * 60;

/**
 * @typedef {"teacher" | "student"} ParticipantRole
 */

/**
 * @typedef {Object} ParticipantTokenPayload
 * @property {string} meetingId
 * @property {string} participantId
 * @property {string} participantName
 * @property {ParticipantRole} role
 * @property {boolean} isGuest
 * @property {string} [userId] - present when isGuest is false
 * @property {number} iat - issued-at, unix seconds
 * @property {number} exp - expiry, unix seconds
 */

function getSecret() {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) {
    throw new Error("BETTER_AUTH_SECRET is not set; cannot sign/verify participant tokens");
  }
  return secret;
}

/**
 * @param {string} payloadB64
 * @param {string} secret
 * @returns {string}
 */
function sign(payloadB64, secret) {
  return createHmac("sha256", secret).update(payloadB64).digest("base64url");
}

/**
 * Create a signed participant token for this join.
 *
 * @param {Omit<ParticipantTokenPayload, "iat" | "exp">} payload
 * @returns {string}
 */
export function createParticipantToken(payload) {
  const secret = getSecret();
  const now = Math.floor(Date.now() / 1000);

  /** @type {ParticipantTokenPayload} */
  const fullPayload = {
    meetingId: payload.meetingId,
    participantId: payload.participantId,
    participantName: payload.participantName,
    role: payload.role,
    isGuest: payload.isGuest,
    ...(payload.userId ? { userId: payload.userId } : {}),
    iat: now,
    exp: now + TOKEN_TTL_SECONDS,
  };

  const payloadB64 = Buffer.from(JSON.stringify(fullPayload), "utf8").toString("base64url");
  const signature = sign(payloadB64, secret);
  return `${payloadB64}.${signature}`;
}

/**
 * Verify a participant token's signature, structure, and expiry.
 *
 * @param {unknown} token
 * @returns {ParticipantTokenPayload | null} the decoded payload, or null if
 *   the token is missing, malformed, tampered, or expired.
 */
export function verifyParticipantToken(token) {
  if (typeof token !== "string" || token.length === 0) return null;

  const dotIndex = token.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex === token.length - 1) return null;

  const payloadB64 = token.slice(0, dotIndex);
  const signature = token.slice(dotIndex + 1);

  let secret;
  try {
    secret = getSecret();
  } catch {
    return null;
  }

  const expectedSignature = sign(payloadB64, secret);

  const signatureBuf = Buffer.from(signature, "base64url");
  const expectedBuf = Buffer.from(expectedSignature, "base64url");
  if (signatureBuf.length !== expectedBuf.length || !timingSafeEqual(signatureBuf, expectedBuf)) {
    return null;
  }

  /** @type {unknown} */
  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  } catch {
    return null;
  }

  if (
    typeof payload !== "object" ||
    payload === null ||
    typeof (/** @type {any} */ (payload).meetingId) !== "string" ||
    typeof (/** @type {any} */ (payload).participantId) !== "string" ||
    typeof (/** @type {any} */ (payload).participantName) !== "string" ||
    /** @type {any} */ (
      payload.role !== "teacher" && /** @type {any} */ (payload).role !== "student"
    ) ||
    typeof (/** @type {any} */ (payload).isGuest) !== "boolean" ||
    typeof (/** @type {any} */ (payload).iat) !== "number" ||
    typeof (/** @type {any} */ (payload).exp) !== "number"
  ) {
    return null;
  }

  const typedPayload = /** @type {ParticipantTokenPayload} */ (payload);

  const now = Math.floor(Date.now() / 1000);
  if (typedPayload.exp < now) return null;

  return typedPayload;
}

/** Header name clients must send the token on for in-meeting guest reads. */
export const PARTICIPANT_TOKEN_HEADER = "x-participant-token";
