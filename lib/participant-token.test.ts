import { test } from "bun:test";
import assert from "node:assert/strict";
import { createParticipantToken, verifyParticipantToken } from "./participant-token.mjs";

// BETTER_AUTH_SECRET is loaded from .env.local/.env by test-preload.ts (see
// bunfig.toml). These tests only need *some* secret to be present; they
// don't depend on its actual value.

test("participant token: round-trips a signed-in payload", () => {
  const token = createParticipantToken({
    meetingId: "meet-1",
    participantId: "participant-1",
    participantName: "Alice",
    role: "teacher",
    isGuest: false,
    userId: "user-1",
  });

  const payload = verifyParticipantToken(token);
  assert.ok(payload, "token should verify");
  assert.equal(payload.meetingId, "meet-1");
  assert.equal(payload.participantId, "participant-1");
  assert.equal(payload.participantName, "Alice");
  assert.equal(payload.role, "teacher");
  assert.equal(payload.isGuest, false);
  assert.equal(payload.userId, "user-1");
  assert.equal(typeof payload.iat, "number");
  assert.equal(typeof payload.exp, "number");
  assert.ok(payload.exp > payload.iat);
});

test("participant token: round-trips a guest payload (no userId)", () => {
  const token = createParticipantToken({
    meetingId: "meet-2",
    participantId: "participant-2",
    participantName: "Bob Guest",
    role: "student",
    isGuest: true,
  });

  const payload = verifyParticipantToken(token);
  assert.ok(payload);
  assert.equal(payload.isGuest, true);
  assert.equal(payload.userId, undefined);
});

test("participant token: rejects a tampered payload segment", () => {
  const token = createParticipantToken({
    meetingId: "meet-3",
    participantId: "participant-3",
    participantName: "Carol",
    role: "student",
    isGuest: true,
  });

  const [payloadB64, signature] = token.split(".");
  const decoded = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  decoded.meetingId = "meet-evil";
  const tamperedPayloadB64 = Buffer.from(JSON.stringify(decoded), "utf8").toString("base64url");
  const tamperedToken = `${tamperedPayloadB64}.${signature}`;

  assert.equal(verifyParticipantToken(tamperedToken), null);
});

test("participant token: rejects a tampered signature", () => {
  const token = createParticipantToken({
    meetingId: "meet-4",
    participantId: "participant-4",
    participantName: "Dave",
    role: "student",
    isGuest: true,
  });

  const [payloadB64] = token.split(".");
  // Flip the signature entirely — still valid base64url, wrong bytes.
  const forgedToken = `${payloadB64}.${"A".repeat(43)}`;

  assert.equal(verifyParticipantToken(forgedToken), null);
});

test("participant token: rejects an expired token", () => {
  // Mint the token with Date.now() faked far in the past, so both iat/exp
  // and the signature are all internally consistent (unlike hand-forging an
  // expired payload, which would also invalidate the signature and really
  // just re-test tamper-rejection instead of expiry).
  const originalNow = Date.now;
  let token: string;
  try {
    Date.now = () => new Date("2020-01-01T00:00:00Z").getTime();
    token = createParticipantToken({
      meetingId: "meet-5",
      participantId: "participant-5",
      participantName: "Eve",
      role: "student",
      isGuest: true,
    });
  } finally {
    Date.now = originalNow;
  }

  assert.equal(verifyParticipantToken(token), null, "token issued in 2020 must be expired now");
});

test("participant token: rejects malformed tokens", () => {
  assert.equal(verifyParticipantToken(""), null);
  assert.equal(verifyParticipantToken("not-a-token"), null);
  assert.equal(verifyParticipantToken("no-dot-here"), null);
  assert.equal(verifyParticipantToken("."), null);
  assert.equal(verifyParticipantToken(".sig"), null);
  assert.equal(verifyParticipantToken("payload."), null);
  // biome-ignore lint/suspicious/noExplicitAny: exercising runtime-unsafe input
  assert.equal(verifyParticipantToken(null as any), null);
  // biome-ignore lint/suspicious/noExplicitAny: exercising runtime-unsafe input
  assert.equal(verifyParticipantToken(undefined as any), null);
});

test("participant token: meetingId mismatch is a caller-side check (payload carries the real meetingId)", () => {
  const token = createParticipantToken({
    meetingId: "meet-real",
    participantId: "participant-real",
    participantName: "Grace",
    role: "student",
    isGuest: true,
  });

  const payload = verifyParticipantToken(token);
  assert.ok(payload);
  // authorizeMeetingRead is what enforces payload.meetingId === requested
  // meetingId; verifyParticipantToken itself just decodes+authenticates.
  assert.notEqual(payload.meetingId, "meet-other");
  assert.equal(payload.meetingId, "meet-real");
});
