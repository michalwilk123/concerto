/**
 * lib/audio-recorder/uploader.ts
 *
 * Streams MediaRecorder output to the server via the tus resumable-upload
 * protocol, per the transport decision in ticket12_architecture_drafts.md
 * ("Transport & reliability layer"): `tus-js-client` with
 * `uploadLengthDeferred: true`, since the final recording length is unknown
 * until `stop()`.
 *
 * tus-js-client's documented streaming pattern (its own MediaRecorder demo)
 * accepts, in place of a `File`/`Blob`, a "Reader" object implementing
 * `read(): Promise<{ value, done }>` — `BlobQueueReader` below is exactly
 * that, fed by `enqueue()` from the engine's `ondataavailable` handler and
 * closed by `finish()` once recording stops (which is how a deferred-length
 * upload is told its final size).
 *
 * Per the plan: the first chunk carries the WebM container header, so a
 * failure before any bytes are *durably accepted by the server* is fatal for
 * the whole recording session (`onFirstChunkFailed`); a later failure (after
 * tus has exhausted its own `retryDelays` backoff) is fatal only for the
 * *current* upload — the recording so far is still salvageable, so it is
 * surfaced as `onIrrecoverableError` and the caller (engine.ts) stops and
 * finalizes what reached the server as a partial clip, rather than
 * restarting.
 *
 * Finding 4 (code review): "durably accepted" must be measured from tus's
 * `onChunkComplete(chunkSize, bytesAccepted, bytesTotal)` — verified against
 * the installed tus-js-client's `lib/index.d.ts` — which fires only after the
 * server has responded 204 to a PATCH. `onProgress(bytesSent, bytesTotal)`
 * fires as bytes are handed to the HTTP layer, *before* the server has
 * accepted anything; using it (as this module previously did) to decide
 * whether the first chunk is safe means a lost first PATCH can be mistaken
 * for a successful one, skipping the mandatory auto-restart and leaving a
 * headerless/no-data recording. `bytesAcceptedValue` (from `onChunkComplete`)
 * is therefore the sole signal for the first-chunk-safe decision below.
 *
 * Finding 3 (code review): the queue backing `BlobQueueReader` used to be
 * unbounded, so a slow uplink could accumulate hours of audio in memory
 * before `stop()` closed the row. `enqueue()` now tracks `pendingBytes`
 * (pushed-but-not-yet-accepted bytes) against two tunable caps: a *soft* cap
 * that only raises a self-clearing `onBackpressure` warning (queueing
 * continues — the first chunk is never dropped, and later chunks are still
 * preferred to be kept rather than dropped on a merely slow uplink), and a
 * much higher *hard* cap past which a later chunk is actually dropped (never
 * the first) to bound memory on a permanently broken uplink; a drop is
 * reported back through the same callback as a gap, never silent.
 */

import { Upload } from "tus-js-client";

/** One chunk read from the queue: `{ value: null, done: true }` signals end-of-stream. */
export interface TusReadResult {
  value: Blob | Uint8Array | null;
  done: boolean;
}

/** The streaming input contract tus-js-client accepts instead of a sized `File`/`Blob`. */
export interface TusStreamReader {
  read(): Promise<TusReadResult>;
}

export interface TusCreateOptions {
  endpoint: string;
  uploadLengthDeferred: true;
  chunkSize: number;
  retryDelays: number[];
  metadata: Record<string, string>;
  onError: (error: Error) => void;
  onProgress: (bytesSent: number) => void;
  /** Fires only once the server has accepted (204'd) a PATCH — see the
   * module doc comment on finding 4. `bytesAccepted` is the cumulative total
   * confirmed so far, matching tus-js-client's real callback signature. */
  onChunkComplete: (chunkSize: number, bytesAccepted: number, bytesTotal: number) => void;
  onSuccess: () => void;
}

/** Handle returned by a tus upload factory; only `start()` is needed here. */
export interface TusUploadHandle {
  start(): void;
}

/** Injectable seam over `new tus.Upload(...)` so uploader logic is unit-testable without a network. */
export type TusUploadFactory = (
  reader: TusStreamReader,
  options: TusCreateOptions,
) => TusUploadHandle;

export interface UploaderCallbacks {
  /** The upload could not be created, or no bytes were ever durably accepted by the server — abort/restart. */
  onFirstChunkFailed(message: string): void;
  /** Bytes were accepted but the upload later became unrecoverable — stop and finalize as partial. */
  onIrrecoverableError(message: string): void;
  /**
   * Fires on every soft-cap transition (`active` edge-triggered — not spammed
   * every enqueue) and again whenever a chunk is actually dropped at the hard
   * cap. `droppedChunks` is the running total; a caller can diff it against
   * the previous call to notice a fresh drop (a gap in the recording).
   */
  onBackpressure(active: boolean, info: { pendingBytes: number; droppedChunks: number }): void;
}

export interface UploaderOptions {
  endpoint: string;
  audioId: string;
  recorderSessionId: string;
  retryDelays?: number[];
  chunkSize?: number;
  createUpload?: TusUploadFactory;
  /** Soft cap (bytes): once pushed-but-not-yet-accepted bytes exceed this,
   * `onBackpressure(true, ...)` fires but chunks keep queueing. Default 64MB. */
  softCapBytes?: number;
  /** Hard cap (bytes): past this, a *later* chunk (never the first) is
   * dropped instead of queued, to bound memory on a permanently broken
   * uplink. Default 4x the soft cap (256MB). */
  hardCapBytes?: number;
}

/** tus default backoff (also the library's own default): fast retry then a few seconds apart. */
const DEFAULT_RETRY_DELAYS = [0, 1000, 3000, 5000];
/** Finite chunk size tus requires for deferred-length streaming; generous vs. a 5s opus chunk. */
const DEFAULT_CHUNK_SIZE = 1024 * 1024;
/** Default soft cap (finding 3): above this, surface backpressure but keep queueing. */
const DEFAULT_SOFT_CAP_BYTES = 64 * 1024 * 1024;
/** Default hard cap (finding 3): above this, drop later chunks (never the first) to bound memory. */
const DEFAULT_HARD_CAP_BYTES = DEFAULT_SOFT_CAP_BYTES * 4;

/** A FIFO queue of not-yet-uploaded chunks, exposed as tus's streaming Reader contract. */
class BlobQueueReader implements TusStreamReader {
  private readonly queue: (Blob | Uint8Array)[] = [];
  private closed = false;
  private pendingResolve: ((result: TusReadResult) => void) | null = null;

  /** Appends a chunk; released from the queue as soon as `read()` consumes it. */
  push(chunk: Blob | Uint8Array): void {
    if (this.closed) return;
    if (this.pendingResolve) {
      const resolve = this.pendingResolve;
      this.pendingResolve = null;
      resolve({ value: chunk, done: false });
      return;
    }
    this.queue.push(chunk);
  }

  /** Marks the stream complete; a pending `read()` (or the next one) resolves with `done: true`. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.pendingResolve) {
      const resolve = this.pendingResolve;
      this.pendingResolve = null;
      resolve({ value: null, done: true });
    }
  }

  read(): Promise<TusReadResult> {
    const next = this.queue.shift();
    if (next !== undefined) {
      return Promise.resolve({ value: next, done: false });
    }
    if (this.closed) {
      return Promise.resolve({ value: null, done: true });
    }
    return new Promise((resolve) => {
      this.pendingResolve = resolve;
    });
  }
}

/** Real tus-js-client factory: wraps the Reader contract in a `tus.Upload`. */
function defaultCreateUpload(reader: TusStreamReader, options: TusCreateOptions): TusUploadHandle {
  const upload = new Upload(reader as unknown as File, options);
  return { start: () => upload.start() };
}

function byteSize(blob: Blob | Uint8Array): number {
  const size = (blob as Blob).size;
  if (typeof size === "number") return size;
  const length = (blob as Uint8Array).length;
  return typeof length === "number" ? length : 0;
}

/**
 * Owns one recording session's tus upload: queues MediaRecorder blobs in
 * order and streams them out, tracking whether any bytes have been durably
 * accepted by the server yet (for the first-chunk-fatal rule above), and
 * applying the bounded-queue/backpressure policy from finding 3.
 */
export class AudioUploader {
  private readonly reader = new BlobQueueReader();
  private readonly options: UploaderOptions;
  private readonly callbacks: UploaderCallbacks;
  private readonly softCapBytes: number;
  private readonly hardCapBytes: number;

  /** Cumulative bytes handed to tus's reader (pushed into the queue), whether
   * or not the server has accepted them yet. */
  private bytesPushedValue = 0;
  /** Cumulative bytes the server has actually accepted (204'd a PATCH for) —
   * see `onChunkComplete` in `start()`. This, not `onProgress`, is the
   * first-chunk-safe signal (finding 4). */
  private bytesAcceptedValue = 0;
  private hasEnqueuedAny = false;
  private backpressureActive = false;
  private droppedChunkCount = 0;
  private finished = false;
  private settleFinish: (() => void) | null = null;

  constructor(options: UploaderOptions, callbacks: UploaderCallbacks) {
    this.options = options;
    this.callbacks = callbacks;
    this.softCapBytes = options.softCapBytes ?? DEFAULT_SOFT_CAP_BYTES;
    this.hardCapBytes = options.hardCapBytes ?? DEFAULT_HARD_CAP_BYTES;
  }

  /** Total bytes the server has durably accepted so far (via `onChunkComplete`). */
  get bytesUploaded(): number {
    return this.bytesAcceptedValue;
  }

  /** Bytes pushed into the queue but not yet accepted by the server — the
   * quantity both the backpressure caps and the stop-time drain deadline
   * (engine.ts) are computed from. */
  get pendingBytes(): number {
    return Math.max(0, this.bytesPushedValue - this.bytesAcceptedValue);
  }

  /** Running count of later (never first) chunks dropped at the hard cap. */
  get droppedChunks(): number {
    return this.droppedChunkCount;
  }

  /** Creates and starts the tus upload against the internal chunk queue. */
  start(): void {
    const createUpload = this.options.createUpload ?? defaultCreateUpload;
    const tusOptions: TusCreateOptions = {
      endpoint: this.options.endpoint,
      uploadLengthDeferred: true,
      chunkSize: this.options.chunkSize ?? DEFAULT_CHUNK_SIZE,
      retryDelays: this.options.retryDelays ?? DEFAULT_RETRY_DELAYS,
      metadata: {
        audioId: this.options.audioId,
        recorderSessionId: this.options.recorderSessionId,
      },
      onError: (error) => this.handleError(error),
      onProgress: () => {
        // Bytes sent, not yet necessarily accepted — intentionally not used
        // for the first-chunk-safe decision (finding 4); kept as a no-op
        // hook point rather than removed, since a future progress UI may
        // want "in flight" vs "accepted" bytes separately.
      },
      onChunkComplete: (_chunkSize, bytesAccepted) => {
        this.bytesAcceptedValue = bytesAccepted;
      },
      onSuccess: () => {
        this.finished = true;
        this.settleFinish?.();
      },
    };
    try {
      const upload = createUpload(this.reader, tusOptions);
      upload.start();
    } catch (error) {
      this.callbacks.onFirstChunkFailed(error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * Queues one MediaRecorder chunk; the Blob reference is dropped as soon as
   * tus reads it. Enforces the bounded-queue policy (finding 3): the very
   * first chunk ever enqueued is never dropped (it carries the WebM header);
   * later chunks raise a self-clearing backpressure warning past the soft
   * cap and are dropped (with a reported gap) only past the much higher hard
   * cap.
   */
  enqueue(blob: Blob): void {
    const size = byteSize(blob);
    const isFirstChunkEver = !this.hasEnqueuedAny;
    this.hasEnqueuedAny = true;

    if (!isFirstChunkEver && this.pendingBytes + size > this.hardCapBytes) {
      // Every drop is its own notable event (a fresh gap), so this always
      // notifies — unlike the soft-cap case below, which is edge-triggered.
      this.droppedChunkCount++;
      this.backpressureActive = true;
      this.callbacks.onBackpressure(true, {
        pendingBytes: this.pendingBytes,
        droppedChunks: this.droppedChunkCount,
      });
      return;
    }

    this.reader.push(blob);
    this.bytesPushedValue += size;
    const active = this.pendingBytes > this.softCapBytes;
    if (active !== this.backpressureActive) {
      this.backpressureActive = active;
      this.callbacks.onBackpressure(active, {
        pendingBytes: this.pendingBytes,
        droppedChunks: this.droppedChunkCount,
      });
    }
  }

  private handleError(error: Error): void {
    if (this.bytesAcceptedValue === 0) {
      this.callbacks.onFirstChunkFailed(error.message);
    } else {
      this.callbacks.onIrrecoverableError(error.message);
    }
  }

  /** Closes the queue (final length) and waits, bounded by `timeoutMs`, for the upload to finish. */
  async finish(timeoutMs = 15000): Promise<{ bytesUploaded: number }> {
    this.reader.close();
    if (!this.finished) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        this.settleFinish = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
    return { bytesUploaded: this.bytesAcceptedValue };
  }

  /** Hard-stops the queue without waiting for completion (used before a first-chunk-failure restart). */
  abort(): void {
    this.reader.close();
  }
}
