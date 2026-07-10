import { test } from "bun:test";
import assert from "node:assert/strict";
import { persistentError } from "./logger";

test("persistentError posts an allowlisted event with keepalive and credentials", async () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as { window?: unknown }).window;
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  try {
    (globalThis as { window?: unknown }).window = {};
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), init });
      return new Response(null, { status: 200 });
    }) as typeof fetch;

    persistentError("recorder.stop_failed", "network down", { meetingId: "meeting-1" });
    await Promise.resolve();

    const request = requests[0];
    assert.equal(request.url, "/api/monitoring/client-error");
    assert.equal(request.init?.keepalive, true);
    assert.equal(request.init?.credentials, "include");
    assert.deepEqual(JSON.parse(String(request.init?.body)), {
      event: "recorder.stop_failed",
      message: "network down",
      context: { meetingId: "meeting-1" },
    });
  } finally {
    globalThis.fetch = originalFetch;
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});

test("persistentError never throws when context cannot be serialized", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {};
  const context: Record<string, unknown> = {};
  context.self = context;
  try {
    assert.doesNotThrow(() => persistentError("recorder.start_failed", "failed", context));
  } finally {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});
