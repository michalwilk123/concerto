import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  AudioUploader,
  type TusCreateOptions,
  type TusReadResult,
  type TusStreamReader,
  type TusUploadHandle,
} from "./uploader";

function baseOptions() {
  return {
    endpoint: "/api/audio-upload",
    audioId: "audio-1",
    recorderSessionId: "session-1",
    meetingId: "meeting-1",
    traceId: "trace-1",
  };
}

/** No-op backpressure callback for tests that don't care about it. */
const noopBackpressure = () => {};

test("uploader: chunks are delivered to the tus reader in enqueue order and released after read", async () => {
  const seen: unknown[] = [];
  let capturedOptions: TusCreateOptions | null = null;

  const uploader = new AudioUploader(
    {
      ...baseOptions(),
      createUpload: (reader: TusStreamReader, options: TusCreateOptions): TusUploadHandle => {
        capturedOptions = options;
        return {
          start: () => {
            void (async () => {
              for (;;) {
                const { value, done } = await reader.read();
                if (value !== null) seen.push(value);
                if (done) {
                  options.onSuccess();
                  return;
                }
              }
            })();
          },
        };
      },
    },
    {
      onFirstChunkFailed: () => assert.fail("should not fail"),
      onIrrecoverableError: () => assert.fail("should not error"),
      onBackpressure: noopBackpressure,
    },
  );

  uploader.start();
  const chunkA = { size: 1, marker: "a" } as unknown as Blob;
  const chunkB = { size: 1, marker: "b" } as unknown as Blob;
  const chunkC = { size: 1, marker: "c" } as unknown as Blob;
  uploader.enqueue(chunkA);
  uploader.enqueue(chunkB);
  uploader.enqueue(chunkC);

  const result = await uploader.finish(1000);

  assert.deepEqual(seen, [chunkA, chunkB, chunkC]);
  assert.equal(result.bytesUploaded, 0); // no onChunkComplete was fired in this fake
  // Non-null assertion: `capturedOptions` is only ever mutated inside the `createUpload`
  // closure above, which TypeScript's control-flow analysis can't see across — `uploader.start()`
  // has already invoked it synchronously by this point.
  assert.ok(capturedOptions !== null, "createUpload was never called");
  const options = capturedOptions as TusCreateOptions;
  assert.equal(options.metadata.audioId, "audio-1");
  assert.equal(options.metadata.recorderSessionId, "session-1");
  assert.equal(options.uploadLengthDeferred, true);
  assert.equal(options.addRequestId, true);
  assert.equal(typeof options.onBeforeRequest, "function");
  assert.equal(typeof options.onAfterResponse, "function");
});

test("uploader: finish() waits for the queue to be flushed and onSuccess to fire", async () => {
  const uploader = new AudioUploader(
    {
      ...baseOptions(),
      createUpload: (reader: TusStreamReader, options: TusCreateOptions): TusUploadHandle => ({
        start: () => {
          void (async () => {
            let total = 0;
            for (;;) {
              const { value, done } = await reader.read();
              if (value) {
                total += 10;
                // Simulate the server accepting each chunk's PATCH (finding 4:
                // the accepted-offset callback, not `onProgress`, is what
                // durable-upload accounting is based on).
                options.onChunkComplete(10, total, total);
              }
              if (done) {
                // Resolve asynchronously to prove finish() actually awaits completion.
                await new Promise((resolve) => setTimeout(resolve, 5));
                options.onSuccess();
                return;
              }
            }
          })();
        },
      }),
    },
    {
      onFirstChunkFailed: () => assert.fail("should not fail"),
      onIrrecoverableError: () => assert.fail("should not error"),
      onBackpressure: noopBackpressure,
    },
  );

  uploader.start();
  uploader.enqueue({ size: 1 } as unknown as Blob);
  uploader.enqueue({ size: 1 } as unknown as Blob);

  const result = await uploader.finish(1000);
  assert.equal(result.bytesUploaded, 20);
});

test("uploader: failure before any bytes are uploaded is reported as first-chunk-failed", async () => {
  let firstChunkMessage: string | null = null;
  const uploader = new AudioUploader(
    {
      ...baseOptions(),
      createUpload: (_reader: TusStreamReader, options: TusCreateOptions): TusUploadHandle => ({
        start: () => {
          options.onError(new Error("connection refused"));
        },
      }),
    },
    {
      onFirstChunkFailed: (message) => {
        firstChunkMessage = message;
      },
      onIrrecoverableError: () => assert.fail("should be first-chunk, not irrecoverable"),
      onBackpressure: noopBackpressure,
    },
  );

  uploader.start();
  assert.equal(firstChunkMessage, "connection refused");
});

test("uploader (finding 4): onProgress firing (bytes sent) before the server ACKs the PATCH is not enough to mark the first chunk safe", async () => {
  let firstChunkMessage: string | null = null;
  const uploader = new AudioUploader(
    {
      ...baseOptions(),
      createUpload: (_reader: TusStreamReader, options: TusCreateOptions): TusUploadHandle => ({
        start: () => {
          // tus fires onProgress as bytes are handed to the HTTP layer —
          // before the server has accepted (204'd) anything. `onChunkComplete`
          // is never called here, simulating a lost first PATCH response.
          options.onProgress(65536, 65536);
          options.onError(new Error("connection dropped mid-PATCH"));
        },
      }),
    },
    {
      onFirstChunkFailed: (message) => {
        firstChunkMessage = message;
      },
      onIrrecoverableError: () =>
        assert.fail("bytes were only *sent*, never accepted — this must be first-chunk-failed"),
      onBackpressure: noopBackpressure,
    },
  );

  uploader.start();
  assert.equal(firstChunkMessage, "connection dropped mid-PATCH");
});

test("uploader: failure after bytes were accepted (onChunkComplete) is irrecoverable, not first-chunk", async () => {
  let irrecoverableMessage: string | null = null;
  const uploader = new AudioUploader(
    {
      ...baseOptions(),
      createUpload: (_reader: TusStreamReader, options: TusCreateOptions): TusUploadHandle => ({
        start: () => {
          options.onChunkComplete(4096, 4096, 4096); // a PATCH was actually accepted
          options.onError(new Error("upstream reset"));
        },
      }),
    },
    {
      onFirstChunkFailed: () => assert.fail("should be irrecoverable, not first-chunk"),
      onIrrecoverableError: (message) => {
        irrecoverableMessage = message;
      },
      onBackpressure: noopBackpressure,
    },
  );

  uploader.start();
  assert.equal(irrecoverableMessage, "upstream reset");
});

test("uploader: an upload that fails to even construct is treated as a first-chunk failure", () => {
  let firstChunkMessage: string | null = null;
  const uploader = new AudioUploader(
    {
      ...baseOptions(),
      createUpload: (): TusUploadHandle => {
        throw new Error("could not resolve host");
      },
    },
    {
      onFirstChunkFailed: (message) => {
        firstChunkMessage = message;
      },
      onIrrecoverableError: () => assert.fail("should be first-chunk, not irrecoverable"),
      onBackpressure: noopBackpressure,
    },
  );

  uploader.start();
  assert.equal(firstChunkMessage, "could not resolve host");
});

test("uploader: reader signals done and releases queued items once consumed", async () => {
  const reads: TusReadResult[] = [];
  const uploader = new AudioUploader(
    {
      ...baseOptions(),
      createUpload: (reader: TusStreamReader, options: TusCreateOptions): TusUploadHandle => ({
        start: () => {
          void (async () => {
            for (;;) {
              const result = await reader.read();
              reads.push(result);
              if (result.done) {
                options.onSuccess();
                return;
              }
            }
          })();
        },
      }),
    },
    {
      onFirstChunkFailed: () => assert.fail("should not fail"),
      onIrrecoverableError: () => assert.fail("should not error"),
      onBackpressure: noopBackpressure,
    },
  );

  uploader.start();
  uploader.enqueue({ size: 1 } as unknown as Blob);
  await uploader.finish(1000);

  assert.equal(reads.length, 2); // one real chunk, then the done sentinel
  assert.equal(reads.at(-1)?.done, true);
});

// ─── Bounded queue / backpressure (finding 3) ───────────────────────────────

test("uploader (finding 3): exceeding the soft cap raises backpressure without dropping anything, and it clears once pending bytes drop back down", () => {
  const events: Array<{ active: boolean; pendingBytes: number; droppedChunks: number }> = [];
  const uploader = new AudioUploader(
    {
      ...baseOptions(),
      softCapBytes: 100,
      hardCapBytes: 1_000_000,
      // Never actually starts a real upload loop — enqueue() alone drives the
      // backpressure accounting under test here.
      createUpload: (): TusUploadHandle => ({ start: () => {} }),
    },
    {
      onFirstChunkFailed: () => assert.fail("should not fail"),
      onIrrecoverableError: () => assert.fail("should not error"),
      onBackpressure: (active, info) => events.push({ active, ...info }),
    },
  );

  uploader.start();
  uploader.enqueue({ size: 40 } as unknown as Blob); // first chunk — pendingBytes 40, under cap
  assert.equal(events.length, 0);

  uploader.enqueue({ size: 40 } as unknown as Blob); // pendingBytes 80, still under 100
  assert.equal(events.length, 0);

  uploader.enqueue({ size: 40 } as unknown as Blob); // pendingBytes 120 > 100 soft cap — trips
  assert.equal(events.length, 1);
  assert.equal(events[0].active, true);
  assert.equal(events[0].droppedChunks, 0);
  assert.equal(uploader.pendingBytes, 120);

  // Still over the soft cap: the backpressure callback is edge-triggered, so
  // another chunk while still active does not re-notify.
  uploader.enqueue({ size: 1 } as unknown as Blob);
  assert.equal(events.length, 1);
});

test("uploader (finding 3): backpressure clears once accepted bytes catch up and pendingBytes drops back under the soft cap", () => {
  const events: Array<{ active: boolean }> = [];
  let onChunkComplete: TusCreateOptions["onChunkComplete"] = () => {};
  const uploader = new AudioUploader(
    {
      ...baseOptions(),
      softCapBytes: 100,
      hardCapBytes: 1_000_000,
      createUpload: (_reader: TusStreamReader, options: TusCreateOptions): TusUploadHandle => {
        onChunkComplete = options.onChunkComplete;
        return { start: () => {} };
      },
    },
    {
      onFirstChunkFailed: () => assert.fail("should not fail"),
      onIrrecoverableError: () => assert.fail("should not error"),
      onBackpressure: (active) => events.push({ active }),
    },
  );

  uploader.start();
  uploader.enqueue({ size: 150 } as unknown as Blob); // first chunk, over the soft cap already
  assert.equal(events.length, 1);
  assert.equal(events[0].active, true);

  // The server accepts the chunk (onChunkComplete advances bytesAccepted),
  // which brings pendingBytes back to 0 — the next enqueue should observe
  // the cap is no longer exceeded and clear the warning.
  onChunkComplete(150, 150, 150);
  uploader.enqueue({ size: 1 } as unknown as Blob);
  assert.equal(events.length, 2);
  assert.equal(events[1].active, false);
});

test("uploader (finding 3): the very first chunk is never dropped, even if it alone would exceed the hard cap", () => {
  const events: Array<{ active: boolean; droppedChunks: number }> = [];
  const uploader = new AudioUploader(
    {
      ...baseOptions(),
      softCapBytes: 10,
      hardCapBytes: 20,
      createUpload: (): TusUploadHandle => ({ start: () => {} }),
    },
    {
      onFirstChunkFailed: () => assert.fail("should not fail"),
      onIrrecoverableError: () => assert.fail("should not error"),
      onBackpressure: (active, info) => events.push({ active, droppedChunks: info.droppedChunks }),
    },
  );

  uploader.start();
  // Larger than both caps — but it's the very first chunk ever, so it must
  // still be queued (it carries the WebM header) rather than dropped.
  uploader.enqueue({ size: 1000 } as unknown as Blob);
  assert.equal(uploader.pendingBytes, 1000);
  assert.equal(uploader.droppedChunks, 0);
});

test("uploader (finding 3): a later chunk past the hard cap is dropped (never the first) and reported as a gap", () => {
  const events: Array<{ active: boolean; pendingBytes: number; droppedChunks: number }> = [];
  const uploader = new AudioUploader(
    {
      ...baseOptions(),
      softCapBytes: 10,
      hardCapBytes: 50,
      createUpload: (): TusUploadHandle => ({ start: () => {} }),
    },
    {
      onFirstChunkFailed: () => assert.fail("should not fail"),
      onIrrecoverableError: () => assert.fail("should not error"),
      onBackpressure: (active, info) => events.push({ active, ...info }),
    },
  );

  uploader.start();
  uploader.enqueue({ size: 5 } as unknown as Blob); // first chunk: always queued
  assert.equal(uploader.pendingBytes, 5);

  uploader.enqueue({ size: 100 } as unknown as Blob); // later chunk, way past hard cap
  assert.equal(uploader.pendingBytes, 5); // dropped — pendingBytes unchanged
  assert.equal(uploader.droppedChunks, 1);
  const dropEvent = events.at(-1);
  assert.equal(dropEvent?.active, true);
  assert.equal(dropEvent?.droppedChunks, 1);

  // A second drop is reported again (each drop is its own notable gap), not
  // swallowed as a no-op repeat of the same "active" state.
  uploader.enqueue({ size: 100 } as unknown as Blob);
  assert.equal(uploader.droppedChunks, 2);
  assert.equal(events.at(-1)?.droppedChunks, 2);
});
