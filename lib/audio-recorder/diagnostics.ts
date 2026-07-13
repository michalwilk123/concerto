const PREFIX = "[RECORDER-DIAG]";
let sequence = 0;

export type RecordingDiagnosticContext = Record<string, unknown>;

/** One JSON line per event so Firefox console output can be copied without expanding objects. */
export function recordingDiagnostic(event: string, context: RecordingDiagnosticContext = {}): void {
  const entry = {
    version: 1,
    timestamp: new Date().toISOString(),
    sequence: ++sequence,
    side: "browser",
    event,
    pageUrl: globalThis.location?.href ?? null,
    pageProtocol: globalThis.location?.protocol ?? null,
    visibility: globalThis.document?.visibilityState ?? null,
    online: globalThis.navigator?.onLine ?? null,
    userAgent: globalThis.navigator?.userAgent ?? null,
    ...context,
  };
  console.info(`${PREFIX} ${JSON.stringify(entry)}`);
}

export function recordingErrorDetails(error: unknown): RecordingDiagnosticContext {
  if (error instanceof Error) {
    const detailed = error as Error & {
      causingError?: Error | null;
      originalRequest?: { getMethod(): string; getURL(): string };
      originalResponse?: { getStatus(): number; getBody(): string } | null;
    };
    return {
      errorName: error.name,
      errorMessage: error.message,
      errorStack: error.stack ?? null,
      causeName: detailed.causingError?.name ?? null,
      causeMessage: detailed.causingError?.message ?? null,
      requestMethod: detailed.originalRequest?.getMethod() ?? null,
      requestUrl: detailed.originalRequest?.getURL() ?? null,
      responseStatus: detailed.originalResponse?.getStatus() ?? null,
      responseBody: detailed.originalResponse?.getBody() ?? null,
    };
  }
  return { errorType: typeof error, errorValue: String(error) };
}
