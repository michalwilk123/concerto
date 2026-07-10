// Single seam for temporarily deactivating external services (Cloudflare
// RealtimeKit, R2/S3) during the Playwright E2E harness — see e2e/README.md.
//
// Consumers: lib/realtimekit.ts, lib/s3-client.ts. When ON, every
// Cloudflare-calling / S3-calling function short-circuits to deterministic
// fake data instead of making a real network call, so the app can boot and
// serve without real credentials.
//
// Safety invariants (do not weaken these):
//   - Defaults OFF: reading the flag with no env var set is a strict no-op,
//     identical to today's behavior in dev/prod.
//   - Hard-disabled whenever NODE_ENV === "production", even if someone sets
//     the env var there by mistake — this must never be able to disable real
//     RealtimeKit/S3 calls in a production deployment. Logs a loud warning
//     once if that happens.
let warnedInProduction = false;

export function isE2eStubExternals(): boolean {
  const requested =
    process.env.E2E_STUB_EXTERNALS === "true" || process.env.E2E_STUB_EXTERNALS === "1";
  if (!requested) return false;

  if (process.env.NODE_ENV === "production") {
    if (!warnedInProduction) {
      warnedInProduction = true;
      console.warn(
        "[e2e-stub] E2E_STUB_EXTERNALS is set but NODE_ENV=production — IGNORING it. " +
          "This flag must never disable real RealtimeKit/S3 calls in production.",
      );
    }
    return false;
  }

  return true;
}
