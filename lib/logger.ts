type LogArgs = unknown[];

// Single logging chokepoint. Swap the implementation here (structured logging,
// transport, etc.) without touching call sites.
export const logger = {
  info: (...args: LogArgs) => console.info(...args),
  warn: (...args: LogArgs) => console.warn(...args),
  error: (...args: LogArgs) => console.error(...args),
};

// ─── Client-side persistent error reporting ────────────────────────────────
// Browser-side counterpart to lib/observability.ts's server-side
// `captureError` (this file is imported by client components/stores and
// must NOT import drizzle — see that module's own header). console.error
// alone disappears on navigation/reload; `persistentError` posts to
// POST /api/monitoring/client-error, which persists via the same
// Postgres-backed sink.
//
// NOT wired into lib/audio-recorder/** yet — hooking the recorder engine's
// start/first-chunk/upload-exhausted/stop failure paths into this is a
// deliberate follow-up (that module is being edited elsewhere concurrently;
// see the observability wiring notes). This export + the route behind it
// exist now so that follow-up is a one-line call at each site, not new
// plumbing. Calling it is always safe: fetch failures (offline, blocked,
// tab closing) are swallowed here, mirroring the server sink's own
// never-throw contract.
export const CLIENT_ERROR_EVENTS = [
  "recorder.start_failed",
  "recorder.first_chunk_failed",
  "recorder.upload_exhausted",
  "recorder.stop_failed",
] as const;

export type ClientErrorEvent = (typeof CLIENT_ERROR_EVENTS)[number];

export function persistentError(
  event: ClientErrorEvent,
  message: string,
  context?: Record<string, unknown>,
): void {
  if (typeof window === "undefined" || typeof fetch !== "function") return;
  try {
    const body = JSON.stringify({ event, message, context });
    fetch("/api/monitoring/client-error", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      keepalive: true, // survives the page unloading right after (e.g. recorder death on tab close)
      body,
    }).catch(() => {
      // Best-effort only — same "never throw" contract as the server sink.
    });
  } catch {
    // JSON.stringify (or fetch construction itself) failed — still never throw.
  }
}
