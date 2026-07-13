const PREFIX = "[RECORDER-DIAG]";
let sequence = 0;

/** Server-side companion to the browser JSON-lines recorder diagnostics. */
export function recordingServerDiagnostic(
  event: string,
  context: Record<string, unknown> = {},
): void {
  console.info(
    `${PREFIX} ${JSON.stringify({
      version: 1,
      timestamp: new Date().toISOString(),
      sequence: ++sequence,
      side: "next-server",
      event,
      pid: process.pid,
      ...context,
    })}`,
  );
}
