// Next 15 stable instrumentation hook. `register()` fires once at server
// boot (both `next dev`/`next start` and custom servers that call
// `next({...}).prepare()`, which server.mjs does).
//
// This file itself MUST stay free of any Node-only imports (child_process,
// fs, os, ...): Next also compiles instrumentation.ts for the "edge" runtime
// pass, and a statically-bundled `node:*` import there throws
// `UnhandledSchemeError` and fails `next build` outright. The actual boot
// logic (which pulls in recording-service.ts, and transitively child_process
// /fs/os) lives in instrumentation-node.ts, dynamically imported only when
// `NEXT_RUNTIME === "nodejs"` — see the Next.js docs' documented split-file
// pattern for this exact problem.
//
// Belt-and-suspenders: `RecordingService.ensureBackgroundJobsStarted()` is
// itself idempotent (globalThis-guarded), so it's also called defensively
// from the /api/room/recording/* route handlers in case this hook doesn't
// fire for some deployment of the custom server — see those routes and
// recording-service.ts's `ensureBackgroundJobsStarted` doc comment.
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    try {
      await import("./instrumentation-node");
    } catch (error) {
      // This dynamic import stays inside the Node-only branch so neither the
      // recording service nor Drizzle enters Next's edge compilation graph.
      const { captureError } = await import("./lib/observability");
      await captureError({
        source: "instrumentation",
        event: "recording.boot_import_failed",
        severity: "fatal",
        error,
      });
      throw error;
    }
  }
}
