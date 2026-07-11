import { afterEach, beforeEach, test } from "bun:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { operationalError } from "@/db/schema";
import {
  _resetPublicKeyCacheForTests,
  authenticateRealtimeKitWebhook,
  verifyRealtimeKitWebhook,
} from "./realtimekit-webhook";

test("RealtimeKit webhook verification accepts the exact signed bytes", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const body = Buffer.from('{"event":"meeting.participantLeft"}');
  const signature = sign("RSA-SHA256", body, privateKey).toString("base64");

  assert.equal(
    verifyRealtimeKitWebhook(
      body,
      signature,
      publicKey.export({ type: "spki", format: "pem" }).toString(),
    ),
    true,
  );
});

test("RealtimeKit webhook verification rejects modified bodies and signatures", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const body = Buffer.from('{"event":"meeting.participantLeft"}');
  const signature = sign("RSA-SHA256", body, privateKey).toString("base64");
  const pem = publicKey.export({ type: "spki", format: "pem" }).toString();

  assert.equal(
    verifyRealtimeKitWebhook(Buffer.from('{"event":"meeting.participantJoined"}'), signature, pem),
    false,
  );
  assert.equal(
    verifyRealtimeKitWebhook(body, Buffer.from("forged").toString("base64"), pem),
    false,
  );
});

// ─── authenticateRealtimeKitWebhook (route-level gate) ─────────────────────
//
// These exercise the full "fetch Cloudflare's public key, then verify"
// pipeline authenticateRealtimeKitWebhook wraps, with `global.fetch` swapped
// out so no real network call happens. `_resetPublicKeyCacheForTests()`
// clears the module-level key cache between tests since the real
// implementation deliberately memoizes a successful fetch for the life of
// the process (see the doc comment on `fetchPublicKey`).

const { privateKey: rtkPrivateKey, publicKey: rtkPublicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const rtkPublicKeyPem = rtkPublicKey.export({ type: "spki", format: "pem" }).toString();

function signBody(body: Buffer): string {
  return sign("RSA-SHA256", body, rtkPrivateKey).toString("base64");
}

function mockPublicKeyFetchOk(): void {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ data: { publicKey: rtkPublicKeyPem } }), {
      status: 200,
    })) as typeof fetch;
}

function mockPublicKeyFetchFailing(): void {
  globalThis.fetch = (async () => {
    throw new Error("simulated network failure reaching Cloudflare");
  }) as typeof fetch;
}

const originalFetch = globalThis.fetch;

beforeEach(() => {
  _resetPublicKeyCacheForTests();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  _resetPublicKeyCacheForTests();
});

// authenticateRealtimeKitWebhook logs via a fire-and-forget
// `captureError(...).catch(() => {})` (never awaited — a webhook's
// accept/reject decision must never wait on, or be able to fail because of,
// a logging write). The DB write can still be in flight the instant the
// function under test returns, so poll briefly instead of reading immediately.
async function latestOperationalErrorFor(event: string, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rows = await db
      .select()
      .from(operationalError)
      .where(eq(operationalError.event, event))
      .orderBy(operationalError.id)
      .limit(50);
    const row = rows.at(-1);
    if (row || Date.now() >= deadline) return row;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test("authenticateRealtimeKitWebhook: accepts a correctly signed request", async () => {
  mockPublicKeyFetchOk();
  const body = Buffer.from('{"event":"meeting.participantLeft"}');
  const request = new Request("http://localhost/api/realtimekit/webhook", {
    method: "POST",
    headers: { "rtk-signature": signBody(body) },
    body,
  });

  const result = await authenticateRealtimeKitWebhook(request);
  assert.ok(result.ok, "a validly signed request must be processed");
  assert.equal(result.ok && result.body.toString("utf8"), body.toString("utf8"));
});

test("authenticateRealtimeKitWebhook: refreshes a cached key once after rotation", async () => {
  const oldKeyPair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const oldPem = oldKeyPair.publicKey.export({ type: "spki", format: "pem" }).toString();
  let keyFetches = 0;
  globalThis.fetch = (async () => {
    keyFetches += 1;
    return new Response(
      JSON.stringify({ data: { publicKey: keyFetches === 1 ? oldPem : rtkPublicKeyPem } }),
      { status: 200 },
    );
  }) as typeof fetch;

  const firstBody = Buffer.from('{"event":"meeting.participantJoined"}');
  const firstRequest = new Request("http://localhost/api/realtimekit/webhook", {
    method: "POST",
    headers: {
      "rtk-signature": sign("RSA-SHA256", firstBody, oldKeyPair.privateKey).toString("base64"),
    },
    body: firstBody,
  });
  assert.ok((await authenticateRealtimeKitWebhook(firstRequest)).ok);

  const rotatedBody = Buffer.from('{"event":"meeting.participantLeft"}');
  const rotatedRequest = new Request("http://localhost/api/realtimekit/webhook", {
    method: "POST",
    headers: { "rtk-signature": signBody(rotatedBody) },
    body: rotatedBody,
  });
  assert.ok((await authenticateRealtimeKitWebhook(rotatedRequest)).ok);
  assert.equal(keyFetches, 2, "the cached key should be refreshed exactly once");
});

test("authenticateRealtimeKitWebhook: rejects a missing signature header (401 from the caller)", async () => {
  mockPublicKeyFetchOk();
  const body = Buffer.from('{"event":"meeting.participantLeft"}');
  const request = new Request("http://localhost/api/realtimekit/webhook", {
    method: "POST",
    body,
  });

  const result = await authenticateRealtimeKitWebhook(request);
  assert.equal(result.ok, false, "a request with no signature header must be rejected");
  assert.equal(!result.ok && result.status, 401);

  // Not asserting the exact `context` value here: captureError deliberately
  // fingerprints on (source, event, errorClass, errorCode) only — never
  // meetingId/context — and coalesces repeat writes to the same fingerprint
  // within a 10s window (flood-control for a sustained attack/outage), so
  // this row may be shared with (and its `context` last-written-by) the
  // "forged signature" test below. Existence + severity is what actually
  // proves the security-relevant logging integration.
  const row = await latestOperationalErrorFor("webhook.signature_invalid");
  assert.ok(row, "a rejection must be logged via captureError");
  assert.equal(row?.severity, "warning");
  assert.equal(typeof row?.context, "object");
});

test("authenticateRealtimeKitWebhook: rejects a forged/invalid signature", async () => {
  mockPublicKeyFetchOk();
  const body = Buffer.from('{"event":"meeting.participantLeft"}');
  const request = new Request("http://localhost/api/realtimekit/webhook", {
    method: "POST",
    headers: { "rtk-signature": Buffer.from("not-a-real-signature").toString("base64") },
    body,
  });

  const result = await authenticateRealtimeKitWebhook(request);
  assert.equal(result.ok, false, "a forged signature must be rejected");
  assert.equal(!result.ok && result.status, 401);

  // Not asserting on the persisted row's `context` here: this shares the
  // exact same captureError fingerprint (source+event+errorClass+errorCode,
  // no meetingId/context in the key) as the "missing header" test above, and
  // captureError deliberately coalesces repeat writes to the same
  // fingerprint within a 10s window (flood-control) — so within one test
  // run, only the first of these two calls is guaranteed to actually persist
  // a row. The behavioral assertion above (`result.ok === false`) is what
  // actually matters for the security property; the persistence contract
  // itself is already covered by the "missing header" and unverifiable-key
  // tests.
});

test("authenticateRealtimeKitWebhook: FAILS CLOSED (rejects, 503, does not process) when Cloudflare's public-key endpoint is unreachable and no pinned key is configured, and logs it at error severity", async () => {
  const previousPinned = process.env.REALTIMEKIT_WEBHOOK_PUBLIC_KEY;
  delete process.env.REALTIMEKIT_WEBHOOK_PUBLIC_KEY;
  try {
    mockPublicKeyFetchFailing();
    const body = Buffer.from('{"event":"meeting.participantJoined"}');
    const request = new Request("http://localhost/api/realtimekit/webhook", {
      method: "POST",
      // A validly-shaped signature wouldn't matter either — verification
      // can't even run without a public key.
      body,
    });

    const result = await authenticateRealtimeKitWebhook(request);
    assert.equal(
      result.ok,
      false,
      "an unreachable key endpoint (no pinned fallback) must fail CLOSED, not process the event",
    );
    // 503 (not 401): this must be a *retryable* rejection so RTK redelivers
    // the event once the key endpoint recovers, rather than the event being
    // permanently lost.
    assert.equal(!result.ok && result.status, 503);

    const row = await latestOperationalErrorFor("webhook.signature_unverifiable");
    assert.ok(row, "the fail-closed path must be logged so ops can see it");
    assert.equal(row?.severity, "error");
  } finally {
    if (previousPinned === undefined) delete process.env.REALTIMEKIT_WEBHOOK_PUBLIC_KEY;
    else process.env.REALTIMEKIT_WEBHOOK_PUBLIC_KEY = previousPinned;
  }
});

test("authenticateRealtimeKitWebhook: a failed key fetch does not permanently wedge verification — a later call retries and can succeed", async () => {
  const previousPinned = process.env.REALTIMEKIT_WEBHOOK_PUBLIC_KEY;
  delete process.env.REALTIMEKIT_WEBHOOK_PUBLIC_KEY;
  try {
    mockPublicKeyFetchFailing();
    const body = Buffer.from('{"event":"meeting.participantLeft"}');
    const failingRequest = new Request("http://localhost/api/realtimekit/webhook", {
      method: "POST",
      headers: { "rtk-signature": signBody(body) },
      body,
    });
    const firstResult = await authenticateRealtimeKitWebhook(failingRequest);
    assert.equal(firstResult.ok, false, "rejects (fails closed) while the key endpoint is down");
    assert.equal(!firstResult.ok && firstResult.status, 503);

    // Cloudflare recovers — a subsequent request must retry the fetch (not
    // reuse a permanently-cached rejected promise) and verify normally.
    mockPublicKeyFetchOk();
    const okRequest = new Request("http://localhost/api/realtimekit/webhook", {
      method: "POST",
      headers: { "rtk-signature": signBody(body) },
      body,
    });
    const secondResult = await authenticateRealtimeKitWebhook(okRequest);
    assert.ok(secondResult.ok, "must verify normally again once the key endpoint recovers");

    // And an invalid signature is still correctly rejected once verification
    // is actually possible again.
    const forgedRequest = new Request("http://localhost/api/realtimekit/webhook", {
      method: "POST",
      headers: { "rtk-signature": Buffer.from("forged").toString("base64") },
      body,
    });
    const thirdResult = await authenticateRealtimeKitWebhook(forgedRequest);
    assert.equal(
      thirdResult.ok,
      false,
      "verification must be strict again once the key is available",
    );
    assert.equal(!thirdResult.ok && thirdResult.status, 401);
  } finally {
    if (previousPinned === undefined) delete process.env.REALTIMEKIT_WEBHOOK_PUBLIC_KEY;
    else process.env.REALTIMEKIT_WEBHOOK_PUBLIC_KEY = previousPinned;
  }
});

test("authenticateRealtimeKitWebhook: falls back to the pinned REALTIMEKIT_WEBHOOK_PUBLIC_KEY and still verifies the signature when the live key-fetch fails", async () => {
  const previousPinned = process.env.REALTIMEKIT_WEBHOOK_PUBLIC_KEY;
  process.env.REALTIMEKIT_WEBHOOK_PUBLIC_KEY = rtkPublicKeyPem;
  try {
    mockPublicKeyFetchFailing();
    const body = Buffer.from('{"event":"meeting.participantLeft"}');

    const okRequest = new Request("http://localhost/api/realtimekit/webhook", {
      method: "POST",
      headers: { "rtk-signature": signBody(body) },
      body,
    });
    const okResult = await authenticateRealtimeKitWebhook(okRequest);
    assert.ok(
      okResult.ok,
      "a validly signed request must still process via the pinned key when the live fetch fails",
    );

    // The pinned key is a fallback SOURCE OF THE KEY, not a bypass of
    // verification — a forged signature must still be rejected.
    const forgedRequest = new Request("http://localhost/api/realtimekit/webhook", {
      method: "POST",
      headers: { "rtk-signature": Buffer.from("forged").toString("base64") },
      body,
    });
    const forgedResult = await authenticateRealtimeKitWebhook(forgedRequest);
    assert.equal(
      forgedResult.ok,
      false,
      "the pinned key path must still reject a forged signature",
    );
    assert.equal(!forgedResult.ok && forgedResult.status, 401);
  } finally {
    if (previousPinned === undefined) delete process.env.REALTIMEKIT_WEBHOOK_PUBLIC_KEY;
    else process.env.REALTIMEKIT_WEBHOOK_PUBLIC_KEY = previousPinned;
  }
});
