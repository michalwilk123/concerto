import { createPublicKey, verify } from "node:crypto";
import { captureError } from "@/lib/observability";

const PUBLIC_KEY_URL = "https://api.realtime.cloudflare.com/.well-known/webhooks.json";

/**
 * Optional pinned fallback for Cloudflare's published RSA public key (PEM,
 * spki format — same shape as the `data.publicKey` field returned by
 * PUBLIC_KEY_URL). Not required: verification works fine on the live fetch
 * alone. Set this only to reduce dependence on that endpoint being reachable
 * from prod at request time — it's consulted *only* when the live fetch
 * fails (see `fetchPublicKey`'s caller), never preferred over a fresh fetch.
 * Rotate this alongside Cloudflare's key if they ever rotate it.
 */
function pinnedPublicKeyFromEnv(): string | undefined {
  const pem = process.env.REALTIMEKIT_WEBHOOK_PUBLIC_KEY;
  return pem && pem.trim().length > 0 ? pem : undefined;
}

let publicKeyPromise: Promise<string> | undefined;

export function verifyRealtimeKitWebhook(
  body: Buffer,
  signature: string,
  publicKeyPem: string,
): boolean {
  try {
    // node:crypto's `verify()` performs the RSA-SHA256 signature check itself
    // (not a raw byte/string compare), which is inherently constant-time
    // with respect to the signature bytes — there is no separate
    // timing-sensitive comparison step to add here.
    return verify(
      "RSA-SHA256",
      body,
      createPublicKey(publicKeyPem),
      Buffer.from(signature, "base64"),
    );
  } catch {
    return false;
  }
}

async function fetchPublicKey(forceRefresh = false): Promise<string> {
  if (forceRefresh) publicKeyPromise = undefined;
  publicKeyPromise ??= (async () => {
    const response = await fetch(PUBLIC_KEY_URL);
    if (!response.ok) throw new Error(`RealtimeKit public key request failed: ${response.status}`);
    const payload = (await response.json()) as { data?: { publicKey?: string } };
    if (!payload.data?.publicKey) throw new Error("RealtimeKit public key response was malformed");
    return payload.data.publicKey;
  })();

  try {
    return await publicKeyPromise;
  } catch (err) {
    // Don't cache a rejected fetch forever: `??=` only assigns once, so
    // without this reset a single transient DNS/network blip on the first
    // webhook call would wedge verification for the rest of the process's
    // life (every subsequent webhook would inherit the same rejected
    // promise). Clearing it here lets the next call retry from scratch.
    publicKeyPromise = undefined;
    throw err;
  }
}

/** Test-only: clears the module-level public-key cache between test cases. */
export function _resetPublicKeyCacheForTests(): void {
  publicKeyPromise = undefined;
}

/**
 * Outcome of {@link authenticateRealtimeKitWebhook}. `ok: false` carries the
 * HTTP status the caller must respond with — see
 * app/api/realtimekit/webhook/route.ts:
 *
 *  - `401`: the request was verifiable and failed verification (missing or
 *    forged signature). A hard, permanent reject — retrying won't help.
 *  - `503`: the request could NOT be verified at all (Cloudflare's
 *    public-key endpoint is down/unreachable and no pinned fallback key is
 *    configured). Deliberately a *retryable* status: RTK/Cloudflare retries
 *    webhook deliveries on 5xx, so once the key endpoint recovers the same
 *    event is redelivered and processed then, rather than being lost.
 */
export type RealtimeKitWebhookAuthResult =
  | { ok: true; body: Buffer }
  | { ok: false; status: 401 | 503 };

/**
 * Verifies the RealtimeKit webhook signature and returns the raw body when
 * the request should be processed, or a rejection (with the status code the
 * caller must respond with) when it must not be.
 *
 * Two distinct failure modes, both hard rejects (owner decision D-A /
 * audio_epic_open_bugs.md finding 6 — an unverifiable event must never be
 * able to mutate meeting/recording state):
 *
 *  - The `rtk-signature` header is missing, or present but fails to verify
 *    against a *successfully obtained* public key. This is exactly the
 *    forged-webhook attack this function exists to stop (anyone who knows an
 *    RTK meeting id could otherwise forge participantJoined/Left events to
 *    kick everyone or corrupt presence/recording state). Hard reject, 401,
 *    logged as `webhook.signature_invalid`.
 *
 *  - No public key could be obtained at all: Cloudflare's public-key
 *    endpoint (PUBLIC_KEY_URL) is unreachable or returns something unusable,
 *    AND no pinned fallback key (`REALTIMEKIT_WEBHOOK_PUBLIC_KEY` env var) is
 *    configured. There is no way to tell a genuine event from a forged one
 *    in this state, so this FAILS CLOSED: the event's state-mutating effects
 *    are never processed. It rejects with 503 rather than silently dropping
 *    the event — RTK retries webhook deliveries on 5xx, so a genuine event
 *    is redelivered (and processed) once the key endpoint recovers, instead
 *    of being lost. Logged as `webhook.signature_unverifiable` at `error`
 *    severity (this is a real operational problem: recording
 *    finalize-on-meeting-end, presence teardown, etc. all stop working via
 *    this webhook for as long as it persists). captureError's own coalescing
 *    (10s per-fingerprint, 60/min ceiling) keeps a sustained outage from
 *    flooding the sink.
 *
 * Operational prerequisite: this assumes RTK actually signs its webhook
 * deliveries and that this deployment's egress can reach
 * api.realtime.cloudflare.com. If either doesn't hold, every webhook call
 * will 503 and meeting-leave/recording teardown driven by this webhook stops
 * working — verify both before relying on this in prod (see the pinned-key
 * env var above as a mitigation for the second one).
 */
export async function authenticateRealtimeKitWebhook(
  request: Request,
): Promise<RealtimeKitWebhookAuthResult> {
  const signature = request.headers.get("rtk-signature");
  const body = Buffer.from(await request.arrayBuffer());

  let publicKey: string;
  try {
    publicKey = await fetchPublicKey();
  } catch (err) {
    const pinned = pinnedPublicKeyFromEnv();
    if (pinned) {
      publicKey = pinned;
    } else {
      captureError({
        source: "realtimekit-webhook",
        event: "webhook.signature_unverifiable",
        severity: "error",
        error: err,
      }).catch(() => {});
      return { ok: false, status: 503 };
    }
  }

  let signatureValid = Boolean(signature) && verifyRealtimeKitWebhook(body, signature!, publicKey);

  // A successfully cached key can become stale when Cloudflare rotates its
  // webhook key. On a verification failure, fetch the published key once
  // more and retry verification before rejecting the delivery. Do not turn
  // a forged signature into an unbounded fetch loop, and do not let a
  // refresh outage change a verifiable rejection from 401 to 503: we did
  // have a usable key for the first verification attempt.
  if (signature && !signatureValid) {
    try {
      const refreshedKey = await fetchPublicKey(true);
      signatureValid = verifyRealtimeKitWebhook(body, signature, refreshedKey);
    } catch {
      // Keep the original invalid-signature outcome.
    }
  }

  if (!signatureValid) {
    captureError({
      source: "realtimekit-webhook",
      event: "webhook.signature_invalid",
      severity: "warning",
      // Note: don't put the word "signature" in a context *key* here —
      // observability.ts's SENSITIVE_KEY_RE redacts any key matching
      // /signature/i (it strips signed-URL/query-string style keys), which
      // would otherwise blank this out to "[REDACTED]".
      context: { headerPresent: Boolean(signature) },
    }).catch(() => {});
    return { ok: false, status: 401 };
  }

  return { ok: true, body };
}
