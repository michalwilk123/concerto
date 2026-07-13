/**
 * lib/audio-recorder/engine.ts
 *
 * Orchestrates the mixer + MediaRecorder + tus uploader into one recording
 * session, and drives the client side of the pinned server contract
 * (`POST /api/room/recording/start` / `/stop`).
 *
 * State machine: idle -> starting -> recording -> stopping -> stopped | failed.
 * `stopped` collapses back to `idle` for the next `start()` call (the public
 * hook further maps `stopped` -> `idle`, since a finished recording and a
 * never-started one look the same to the UI — see hooks/useAudioRecorder.ts).
 */

import { recordingDiagnostic, recordingErrorDetails } from "@/lib/audio-recorder/diagnostics";
import {
  AudioMixer,
  type MixerParticipantLevel,
  type RtkMeetingLike,
} from "@/lib/audio-recorder/mixer";
import { AudioUploader, type TusUploadFactory } from "@/lib/audio-recorder/uploader";
import { persistentError } from "@/lib/logger";

export type RecorderState = "idle" | "starting" | "recording" | "stopping" | "stopped" | "failed";

export type RecorderStateEvent =
  | { type: "start-requested" }
  | { type: "start-succeeded" }
  | { type: "start-failed" }
  | { type: "stop-requested" }
  | { type: "stopped" }
  | { type: "fatal-error" };

export interface AudioRecorderWarning {
  kind: "participant-silent" | "mix-silent" | "context-suspended" | "upload-backpressure";
  participantName?: string;
}

export type EngineEvent =
  | { kind: "state"; state: RecorderState }
  | { kind: "elapsed"; elapsedSec: number }
  | { kind: "warnings"; warnings: AudioRecorderWarning[] }
  | { kind: "error"; message: string };

/** The subset of `AudioMixer`'s public API the engine depends on — lets tests
 * substitute a fake mixer without a real AudioContext/DOM. */
export interface RecorderMixerLike {
  start(): MediaStream;
  stop(): void;
  getLevels(): MixerParticipantLevel[];
  getMixLevel(): number;
  readonly contextState: "suspended" | "running" | "closed" | "interrupted" | "unknown";
  /** Attempts to resume a suspended AudioContext right now and resolves with
   * the resulting state (finding 8) — awaited immediately after `start()`,
   * before MediaRecorder is allowed to start. */
  ensureResumed(): Promise<"suspended" | "running" | "closed" | "interrupted" | "unknown">;
}

/** The subset of `MediaRecorder`'s API the engine depends on — lets tests
 * substitute a fake recorder without a real MediaRecorder/DOM. A real
 * `MediaRecorder` instance satisfies this structurally. */
export interface MediaRecorderLike {
  state: "inactive" | "recording" | "paused";
  ondataavailable: ((this: MediaRecorder, ev: BlobEvent) => unknown) | null;
  onerror: ((this: MediaRecorder, ev: ErrorEvent) => unknown) | null;
  onstart: ((this: MediaRecorder, ev: Event) => unknown) | null;
  onstop: ((this: MediaRecorder, ev: Event) => unknown) | null;
  start(timeslice?: number): void;
  stop(): void;
  requestData(): void;
}

export interface RecordingEngineOptions {
  meeting: RtkMeetingLike;
  meetingId: string;
  onEvent: (event: EngineEvent) => void;
  /** Test seam; defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Test seam clock; defaults to `Date.now`. */
  now?: () => number;
  /** Test seam; defaults to `(meeting) => new AudioMixer(meeting)`. */
  createMixer?: (meeting: RtkMeetingLike) => RecorderMixerLike;
  /** Test seam; defaults to `(stream, mimeType) => new MediaRecorder(stream, { mimeType })`. */
  createRecorder?: (stream: MediaStream, mimeType: string) => MediaRecorderLike;
  /** Test seam: delay before the one restart-retry on a transient 409 (see
   * `handleFirstChunkFailed`); defaults to `RESTART_RETRY_DELAY_MS`. */
  restartRetryDelayMs?: number;
  /** Test seam: passed straight through as the internal `AudioUploader`'s
   * `createUpload` factory (see lib/audio-recorder/uploader.ts) so tests can
   * simulate upload success/failure without a real tus-js-client network call. */
  createTusUpload?: TusUploadFactory;
  /** Test seams for the stop-time drain deadline (finding 3(b)); default to
   * `STOP_DRAIN_MIN_MS`/`STOP_DRAIN_MAX_MS`/`STOP_DRAIN_BYTES_PER_SEC`. Real
   * callers never need to set these — they exist so tests can use a fast
   * bounded wait instead of the real multi-second-to-2-minute deadline. */
  stopDrainMinMs?: number;
  stopDrainMaxMs?: number;
  stopDrainBytesPerSec?: number;
  /** Test seam for the server-mirrored 2h client cap. */
  maxRecordingDurationMs?: number;
}

interface StartRouteResponse {
  audioId: string;
  recorderSessionId: string;
  uploadEndpoint: string;
}

const SILENCE_TICK_MS = 5000;
/** ~20s of sustained silence (at a 5s tick) before a warning fires. */
const SILENCE_SUSTAINED_TICKS = 4;
const SILENCE_LEVEL_THRESHOLD = 0.02;
/** Periodic `requestData()` flush — insurance against a throttled/backgrounded tab. */
const FLUSH_INTERVAL_MS = 15000;
const MAX_RECORDING_DURATION_MS = 2 * 60 * 60 * 1000;
/** Delay before retrying a restart's start-route call once on a transient 409
 * (the previous recording row may still be releasing server-side). */
const RESTART_RETRY_DELAY_MS = 2000;

/**
 * Finding 3(b): the old flat 15s stop-drain timeout could cut off minutes of
 * still-queued audio on a slow uplink. The drain deadline now scales with
 * how much is actually pending (uploader.pendingBytes), bounded to
 * [STOP_DRAIN_MIN_MS, STOP_DRAIN_MAX_MS].
 */
const STOP_DRAIN_MIN_MS = 15_000;
const STOP_DRAIN_MAX_MS = 2 * 60 * 1000;
/** Conservative assumed sustained uplink (128kbps) used only to scale the
 * drain deadline — not a real throughput measurement. */
const STOP_DRAIN_BYTES_PER_SEC = (128 * 1000) / 8;

/** Computes the bounded stop-drain deadline for a given amount of pending
 * (queued-but-unaccepted) audio bytes. Exported for direct unit testing of
 * the scaling/clamping — see engine.test.ts. */
export function computeDrainTimeoutMs(
  pendingBytes: number,
  minMs: number = STOP_DRAIN_MIN_MS,
  maxMs: number = STOP_DRAIN_MAX_MS,
  bytesPerSec: number = STOP_DRAIN_BYTES_PER_SEC,
): number {
  const scaledMs = (pendingBytes / bytesPerSec) * 1000;
  return Math.min(maxMs, Math.max(minMs, scaledMs));
}

/** Pure reducer for the recorder's state machine — see engine.test.ts. */
export function nextRecorderState(
  current: RecorderState,
  event: RecorderStateEvent,
): RecorderState {
  switch (event.type) {
    case "start-requested":
      return current === "idle" || current === "stopped" || current === "failed"
        ? "starting"
        : current;
    case "start-succeeded":
      return current === "starting" ? "recording" : current;
    case "start-failed":
      return "failed";
    case "stop-requested":
      return current === "recording" || current === "starting" ? "stopping" : current;
    case "stopped":
      return current === "stopping" ? "stopped" : current;
    case "fatal-error":
      return "failed";
    default:
      return current;
  }
}

/** Picks the actual MediaRecorder mimeType to record with, preferring opus. */
export function pickRecorderMimeType(
  isTypeSupported: (type: string) => boolean = (type) =>
    typeof MediaRecorder !== "undefined" ? MediaRecorder.isTypeSupported(type) : false,
): string | null {
  const candidates = ["audio/webm;codecs=opus", "audio/webm"];
  for (const candidate of candidates) {
    if (isTypeSupported(candidate)) return candidate;
  }
  return null;
}

/** Whether this browser/environment can record at all (MediaRecorder + a usable mimeType). */
export function isRecorderEnvironmentSupported(): boolean {
  if (typeof window === "undefined" || typeof MediaRecorder === "undefined") return false;
  return pickRecorderMimeType() !== null;
}

/** Calls the browser global as a global function, preserving Firefox's required Window receiver. */
const browserFetch: typeof fetch = (input, init) => fetch(input, init);

interface SilenceTrackerCounts {
  participants: Map<string, number>;
  mix: number;
  suspended: number;
}

/** Fresh, zeroed silence-debounce counters for one recording session. */
export function createSilenceTracker(): SilenceTrackerCounts {
  return { participants: new Map(), mix: 0, suspended: 0 };
}

export interface SilenceCheckInput {
  levels: MixerParticipantLevel[];
  mixLevel: number;
  contextState: "suspended" | "running" | "closed" | "interrupted" | "unknown";
}

/**
 * Advances the silence-debounce counters by one tick and returns the warnings
 * that are *currently* active (self-clearing: a warning disappears from the
 * returned list as soon as its condition recovers).
 */
export function tickSilenceTracker(
  counts: SilenceTrackerCounts,
  input: SilenceCheckInput,
  sustainedTicks: number = SILENCE_SUSTAINED_TICKS,
  threshold: number = SILENCE_LEVEL_THRESHOLD,
): AudioRecorderWarning[] {
  const warnings: AudioRecorderWarning[] = [];
  const seen = new Set<string>();

  for (const level of input.levels) {
    seen.add(level.participantId);
    if (!level.enabled) {
      counts.participants.set(level.participantId, 0);
      continue;
    }
    const silent = level.level < threshold;
    const prev = counts.participants.get(level.participantId) ?? 0;
    const next = silent ? prev + 1 : 0;
    counts.participants.set(level.participantId, next);
    if (next >= sustainedTicks) {
      warnings.push({ kind: "participant-silent", participantName: level.name });
    }
  }
  for (const id of Array.from(counts.participants.keys())) {
    if (!seen.has(id)) counts.participants.delete(id);
  }

  counts.mix = input.mixLevel < threshold ? counts.mix + 1 : 0;
  if (counts.mix >= sustainedTicks) {
    warnings.push({ kind: "mix-silent" });
  }

  counts.suspended = input.contextState === "suspended" ? counts.suspended + 1 : 0;
  if (counts.suspended >= 1) {
    warnings.push({ kind: "context-suspended" });
  }

  return warnings;
}

/** Orchestrates one recording session: mixer + MediaRecorder + uploader + server calls. */
export class RecordingEngine {
  private readonly traceId = globalThis.crypto.randomUUID();
  private state: RecorderState = "idle";
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly createMixerImpl: (meeting: RtkMeetingLike) => RecorderMixerLike;
  private readonly createRecorderImpl: (stream: MediaStream, mimeType: string) => MediaRecorderLike;
  private readonly restartRetryDelayMs: number;
  private readonly stopDrainMinMs: number;
  private readonly stopDrainMaxMs: number;
  private readonly stopDrainBytesPerSec: number;
  private readonly maxRecordingDurationMs: number;

  private mixer: RecorderMixerLike | null = null;
  private uploader: AudioUploader | null = null;
  private recorder: MediaRecorderLike | null = null;

  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private silenceTimer: ReturnType<typeof setInterval> | null = null;
  private elapsedTimer: ReturnType<typeof setInterval> | null = null;
  private maxDurationTimer: ReturnType<typeof setTimeout> | null = null;
  private startedAtMs: number | null = null;
  private readonly silenceCounts = createSilenceTracker();
  /** Latest silence-tracker output, merged with `backpressureWarning` on every emit (see `emitWarnings`). */
  private lastSilenceWarnings: AudioRecorderWarning[] = [];
  /** Set/cleared by the uploader's `onBackpressure` callback; merged into the next `emitWarnings` call. */
  private backpressureWarning: AudioRecorderWarning | null = null;
  /** Last-seen `droppedChunks` count from the uploader, so a fresh drop (a gap) is only reported once. */
  private lastDroppedChunks = 0;
  private restarted = false;
  /** Whether the restart's own start-route call has already consumed its one
   * retry-on-409 (see `callStartRoute`). */
  private restartRetried = false;
  /**
   * Finding 5 (client side, audio_epic_open_bugs.md): the `audioId` THIS
   * session's start-route response returned. Threaded into every
   * `callStopRoute()` call so a delayed/duplicate stop (the 2h auto-stop
   * firing late, a slow drain finishing after the fact, or a stray retry)
   * can only ever stop the recording this engine instance actually owns —
   * never a newer sequential recording that started in the meantime
   * (decision 13, enriched_ticket_spec.md). Deliberately NOT reset in
   * `cleanupLocal()`: it is only ever read while a `callStopRoute()` for
   * *this* session could still be in flight, and `start()` always assigns a
   * fresh value before any later session's stop call could occur, so a
   * stale value here is never actually read for the wrong session.
   */
  private currentAudioId: string | null = null;
  /** Finding 7: set by `stopRemotely()` — once true, the uploader's
   * first-chunk/irrecoverable-error callbacks are treated as expected
   * fallout of a server-initiated stop (e.g. the in-flight PATCH now 410s)
   * rather than a genuine failure, so no misleading "upload failed" error
   * event is emitted for a recording that actually ended cleanly. */
  private suppressUploadErrorEvents = false;

  constructor(private readonly options: RecordingEngineOptions) {
    const fetchImpl = options.fetchImpl ?? browserFetch;
    this.fetchImpl = (input, init) => fetchImpl(input, init);
    this.now = options.now ?? Date.now;
    this.createMixerImpl = options.createMixer ?? ((meeting) => new AudioMixer(meeting));
    this.createRecorderImpl =
      options.createRecorder ?? ((stream, mimeType) => new MediaRecorder(stream, { mimeType }));
    this.restartRetryDelayMs = options.restartRetryDelayMs ?? RESTART_RETRY_DELAY_MS;
    this.stopDrainMinMs = options.stopDrainMinMs ?? STOP_DRAIN_MIN_MS;
    this.stopDrainMaxMs = options.stopDrainMaxMs ?? STOP_DRAIN_MAX_MS;
    this.stopDrainBytesPerSec = options.stopDrainBytesPerSec ?? STOP_DRAIN_BYTES_PER_SEC;
    this.maxRecordingDurationMs = options.maxRecordingDurationMs ?? MAX_RECORDING_DURATION_MS;
    this.diag("engine.constructed", {
      maxRecordingDurationMs: this.maxRecordingDurationMs,
      stopDrainMinMs: this.stopDrainMinMs,
      stopDrainMaxMs: this.stopDrainMaxMs,
      stopDrainBytesPerSec: this.stopDrainBytesPerSec,
    });
  }

  private diag(event: string, context: Record<string, unknown> = {}): void {
    recordingDiagnostic(event, {
      traceId: this.traceId,
      meetingId: this.options.meetingId,
      audioId: this.currentAudioId,
      recorderState: this.state,
      ...context,
    });
  }

  private transition(event: RecorderStateEvent): void {
    const previous = this.state;
    const next = nextRecorderState(this.state, event);
    if (next === this.state) {
      this.diag("state.unchanged", { stateEvent: event.type, previous, next });
      return;
    }
    this.state = next;
    this.diag("state.changed", { stateEvent: event.type, previous, next });
    this.options.onEvent({ kind: "state", state: next });
  }

  /**
   * Starts a new recording session; resolves once MediaRecorder has actually started.
   * `isRestartAttempt` is set internally when this call is the auto-restart
   * following a first-chunk failure — it allows the start-route call one
   * retry on a transient 409 (see `callStartRoute`).
   */
  async start(opts: { isRestartAttempt?: boolean } = {}): Promise<void> {
    this.diag("start.requested", { isRestartAttempt: opts.isRestartAttempt ?? false });
    const before = this.state;
    this.transition({ type: "start-requested" });
    if (this.state === before) return;

    // Finding 5: once the start route has created the server-side row, any
    // later failure in this method must not leave that row stuck in
    // `recording` — it's stopped (best-effort) in the catch block below.
    let rowCreated = false;
    try {
      const mimeType = pickRecorderMimeType();
      this.diag("recorder.mime.selected", { mimeType });
      if (!mimeType) {
        throw new Error("No supported audio recording format (opus/webm) in this browser.");
      }

      const startRes = await this.callStartRoute(opts.isRestartAttempt ?? false);
      rowCreated = true;
      this.currentAudioId = startRes.audioId;
      this.diag("start.row.created", {
        recorderSessionId: startRes.recorderSessionId,
        uploadEndpoint: startRes.uploadEndpoint,
        resolvedUploadEndpoint: globalThis.location
          ? new URL(startRes.uploadEndpoint, globalThis.location.href).href
          : null,
      });

      const mixer = this.createMixerImpl(this.options.meeting);
      const stream = mixer.start();
      this.mixer = mixer;
      this.diag("mixer.started", {
        audioTrackCount: stream.getAudioTracks?.().length ?? null,
        contextState: mixer.contextState,
      });

      // Finding 8: attempt resume immediately and require the context to
      // actually be running before we let MediaRecorder start — proceeding
      // while `suspended` would silently record silence.
      const contextState = await mixer.ensureResumed();
      this.diag("audio_context.checked", { contextState });
      if (contextState === "suspended") {
        throw new Error(
          "Audio is suspended in this browser tab (no user interaction yet) — cannot start recording.",
        );
      }

      const uploader = new AudioUploader(
        {
          endpoint: startRes.uploadEndpoint,
          audioId: startRes.audioId,
          recorderSessionId: startRes.recorderSessionId,
          meetingId: this.options.meetingId,
          traceId: this.traceId,
          createUpload: this.options.createTusUpload,
        },
        {
          onFirstChunkFailed: (message) => this.handleFirstChunkFailed(message),
          onIrrecoverableError: (message) => this.handleIrrecoverableError(message),
          onBackpressure: (active, info) => this.handleBackpressure(active, info),
        },
      );
      uploader.start();
      this.uploader = uploader;

      const recorder = this.createRecorderImpl(stream, mimeType);
      recorder.ondataavailable = (event) => {
        this.diag("media_recorder.chunk.available", {
          size: event.data?.size ?? 0,
          type: event.data?.type ?? null,
          timecode: event.timecode ?? null,
        });
        if (event.data && event.data.size > 0) uploader.enqueue(event.data);
      };
      recorder.onerror = (event) => {
        this.diag("media_recorder.error", {
          message: event.message,
          filename: event.filename,
          lineno: event.lineno,
          colno: event.colno,
        });
        this.handleIrrecoverableError("MediaRecorder error");
      };
      this.recorder = recorder;

      await new Promise<void>((resolve) => {
        let settled = false;
        const settle = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        recorder.onstart = () => {
          this.startedAtMs = this.now();
          this.diag("media_recorder.started", {
            startedAtMs: this.startedAtMs,
            timesliceMs: 5000,
          });
          this.beginElapsedTicker();
          settle();
        };
        recorder.start(5000);
        this.diag("media_recorder.start.called", { timesliceMs: 5000 });
        setTimeout(settle, 3000);
      });

      this.flushTimer = setInterval(() => {
        if (this.state === "recording") {
          try {
            this.diag("media_recorder.flush.requested");
            recorder.requestData();
          } catch (error) {
            this.diag("media_recorder.flush.failed", recordingErrorDetails(error));
            // best-effort flush; MediaRecorder may already be stopping
          }
        }
      }, FLUSH_INTERVAL_MS);
      this.silenceTimer = setInterval(() => this.checkSilence(), SILENCE_TICK_MS);
      this.maxDurationTimer = setTimeout(() => {
        void this.stop("max-duration");
      }, this.maxRecordingDurationMs);

      this.transition({ type: "start-succeeded" });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.diag("start.failed", { rowCreated, ...recordingErrorDetails(error) });
      persistentError("recorder.start_failed", message, { meetingId: this.options.meetingId });
      this.cleanupLocal();
      if (rowCreated) {
        // Best-effort: the server row exists but local capture never got
        // off the ground — stop it now rather than leaving the meeting's
        // recording indicator (and the one-active-recording gate) stuck
        // until the server's ~20s dead-recorder sweep notices.
        await this.callStopRoute();
      }
      this.options.onEvent({ kind: "error", message });
      this.transition({ type: "start-failed" });
    }
  }

  private beginElapsedTicker(): void {
    this.elapsedTimer = setInterval(() => {
      const startedAt = this.startedAtMs ?? this.now();
      const elapsedSec = Math.floor((this.now() - startedAt) / 1000);
      this.diag("recording.elapsed", { elapsedSec });
      this.options.onEvent({
        kind: "elapsed",
        elapsedSec,
      });
    }, 1000);
  }

  private checkSilence(): void {
    if (!this.mixer) return;
    const levels = this.mixer.getLevels();
    const mixLevel = this.mixer.getMixLevel();
    this.diag("audio_levels.sampled", {
      contextState: this.mixer.contextState,
      mixLevel,
      participants: levels,
    });
    this.lastSilenceWarnings = tickSilenceTracker(this.silenceCounts, {
      levels,
      mixLevel,
      contextState: this.mixer.contextState,
    });
    this.emitWarnings();
  }

  /** Emits the current warnings snapshot: the silence-tracker's self-clearing
   * warnings plus the uploader's backpressure warning, if active. */
  private emitWarnings(): void {
    const warnings = this.backpressureWarning
      ? [...this.lastSilenceWarnings, this.backpressureWarning]
      : this.lastSilenceWarnings;
    this.options.onEvent({ kind: "warnings", warnings });
  }

  /** Finding 3: the uploader's bounded-queue backpressure signal. `active`
   * latches/clears the self-clearing `upload-backpressure` warning; a fresh
   * hard-cap drop (droppedChunks increasing) is additionally reported once
   * as an error-channel notice, since a dropped chunk is a real gap. */
  private handleBackpressure(
    active: boolean,
    info: { pendingBytes: number; droppedChunks: number },
  ): void {
    this.diag("upload.backpressure", { active, ...info });
    this.backpressureWarning = active ? { kind: "upload-backpressure" } : null;
    if (info.droppedChunks > this.lastDroppedChunks) {
      this.lastDroppedChunks = info.droppedChunks;
      this.options.onEvent({
        kind: "error",
        message: `Recording upload fell far behind the microphone: ${info.droppedChunks} audio chunk(s) were dropped to bound memory use. The recording will have a gap.`,
      });
    }
    this.emitWarnings();
  }

  /** First-chunk (fatal) failure: abort this attempt and auto-restart the recording once. */
  private handleFirstChunkFailed(message: string): void {
    this.diag("upload.first_chunk_failed", {
      message,
      suppressed: this.suppressUploadErrorEvents,
      retryAttempted: this.restarted,
    });
    if (this.suppressUploadErrorEvents) return;
    persistentError("recorder.first_chunk_failed", message, {
      meetingId: this.options.meetingId,
      retryAttempted: this.restarted,
    });
    if (this.restarted) {
      this.options.onEvent({
        kind: "error",
        message: `Could not start recording after a retry: ${message}`,
      });
      this.clearTimers();
      this.cleanupLocal();
      // Finding 5: the restart attempt's own start-route call already
      // created a server-side row before this second failure — abandon it
      // properly rather than leaving it stuck in `recording`.
      void this.callStopRoute();
      this.transition({ type: "fatal-error" });
      return;
    }
    this.restarted = true;
    this.clearTimers();
    // Stop the old MediaRecorder, detach its handlers, and release it before
    // the restarted session begins — otherwise the orphaned recorder keeps
    // firing `ondataavailable` against a now-finished uploader while the
    // restarted session's fresh recorder/uploader are spinning up.
    this.cleanupLocal();
    // The state machine's `start-requested` guard only allows a fresh start
    // from idle/stopped/failed; reset here so the restart below isn't a
    // silent no-op (this is an internal recovery reset, not a public event).
    this.state = "idle";
    void this.callStopRoute().finally(() => {
      void this.start({ isRestartAttempt: true });
    });
  }

  /** A later, unrecoverable upload failure: stop recording and let the server finalize a partial clip. */
  private handleIrrecoverableError(message: string): void {
    this.diag("upload.irrecoverable_error", {
      message,
      suppressed: this.suppressUploadErrorEvents,
    });
    if (this.suppressUploadErrorEvents) return;
    persistentError("recorder.upload_exhausted", message, { meetingId: this.options.meetingId });
    this.options.onEvent({
      kind: "error",
      message: `Recording upload failed (${message}). Stopping and saving what was captured.`,
    });
    void this.stop();
  }

  /** Stops the current recording session: flushes, finalizes the upload, and calls the stop route. */
  async stop(failureReason: "max-duration" | null = null): Promise<void> {
    this.diag("stop.requested", { failureReason });
    const before = this.state;
    this.transition({ type: "stop-requested" });
    if (this.state === before) return;

    this.clearTimers();
    try {
      const recorder = this.recorder;
      if (recorder && recorder.state !== "inactive") {
        this.diag("media_recorder.stop.started", { mediaRecorderState: recorder.state });
        await new Promise<void>((resolve) => {
          let settled = false;
          const settle = () => {
            if (settled) return;
            settled = true;
            resolve();
          };
          recorder.onstop = settle;
          try {
            recorder.requestData();
          } catch (error) {
            this.diag("media_recorder.final_flush.failed", recordingErrorDetails(error));
            // ignore — recorder may already be stopping
          }
          recorder.stop();
          this.diag("media_recorder.stop.called");
          setTimeout(settle, 5000);
        });
      }
      if (this.uploader) {
        const uploader = this.uploader;
        // Finding 3(b): drain the queue with a deadline scaled to how much
        // is actually still pending, instead of a flat 15s — a slow uplink
        // can otherwise lose minutes of already-recorded audio at stop.
        const drainTimeoutMs = computeDrainTimeoutMs(
          uploader.pendingBytes,
          this.stopDrainMinMs,
          this.stopDrainMaxMs,
          this.stopDrainBytesPerSec,
        );
        this.diag("upload.drain.started", {
          drainTimeoutMs,
          pendingBytes: uploader.pendingBytes,
          bytesUploaded: uploader.bytesUploaded,
          droppedChunks: uploader.droppedChunks,
        });
        const finishResult = await uploader.finish(drainTimeoutMs);
        this.diag("upload.drain.finished", {
          drainTimeoutMs,
          pendingBytes: uploader.pendingBytes,
          bytesUploaded: finishResult.bytesUploaded,
          droppedChunks: uploader.droppedChunks,
        });
        // Finding 10: if a concurrent `stopRemotely()` fired during this
        // drain (another admin/teacher's stop reached the server first, the
        // 2h backstop, or meeting teardown), `suppressUploadErrorEvents` is
        // now latched — the drain was cut short on purpose, so any leftover
        // `pendingBytes` here is expected fallout of that clean remote stop,
        // not a real failure. Reporting it anyway would surface a
        // misleading "upload failed"-style error for a recording that in
        // fact ended cleanly (the `recording_status` "stopped" broadcast
        // already told the user, via a neutral toast).
        if (uploader.pendingBytes > 0 && !this.suppressUploadErrorEvents) {
          this.options.onEvent({
            kind: "error",
            message: `Recording stopped with ~${Math.ceil(uploader.pendingBytes / 1024)} KB of audio not yet confirmed uploaded after waiting; the tail may be lost.`,
          });
        }
      }
      await this.callStopRoute(failureReason);
    } finally {
      this.diag("stop.local_cleanup");
      this.cleanupLocal();
      this.transition({ type: "stopped" });
    }
  }

  /**
   * Finding 7: local-only teardown for when the SERVER has already ended
   * this recording — another admin/teacher stopped it, the 2h backstop
   * fired, or meeting teardown ran — and the UI's `recording_status`
   * listener is the one calling this on the originating browser. Unlike
   * `stop()`, this never re-POSTs `/api/room/recording/stop` (the row is
   * already gone server-side, so that call would be a pointless no-op at
   * best) and it does not wait for the upload queue to drain: any bytes
   * still in flight will very plausibly 410 against the now-finalized
   * upload, and `suppressUploadErrorEvents` (set below) ensures that
   * expected 410 is swallowed instead of surfacing as a misleading "upload
   * failed" toast for a recording that in fact ended cleanly.
   */
  stopRemotely(): void {
    this.diag("stop.remote_received");
    // Finding 10: latch this FIRST and unconditionally — before the
    // early-return below — so that even when this fires while our own
    // manual `stop()` is already mid-drain ("stopping"), any uploader
    // callback that arrives afterward (including one belonging to that
    // already-running `stop()` call) is treated as expected fallout of a
    // clean remote stop rather than a real failure.
    this.suppressUploadErrorEvents = true;

    const before = this.state;
    this.transition({ type: "stop-requested" });
    // Normally a same-state result means "nothing to tear down" (idle,
    // already stopped/failed) and we can bail out. But `stop-requested` is
    // ALSO a no-op transition from "stopping" itself (see
    // `nextRecorderState`) — and that is precisely the case this fix
    // targets: a remote stop arriving while our own local `stop()` is still
    // draining the uploader. Previously this no-op caused `stopRemotely()`
    // to do nothing at all, leaving that drain to run for up to its full
    // (up to 2-minute) deadline against a server that had already ended the
    // recording. Fall through and tear down anyway in that one case.
    if (this.state === before && before !== "stopping") return;

    this.clearTimers();
    // Unblocks a `stop()` call that may already be awaiting
    // `uploader.finish()` on this same instance — closing the queue lets
    // tus settle (success or a now-final error) well before any drain
    // deadline, instead of leaving that awaiter to hang.
    this.uploader?.abort();
    this.cleanupLocal();
    // `transition()` itself no-ops (no duplicate event) if we're somehow
    // already at "stopped" — safe to call unconditionally.
    this.transition({ type: "stopped" });
  }

  /** Best-effort local teardown (e.g. on component unmount) — does not call the server stop route. */
  dispose(): void {
    this.diag("engine.disposed");
    this.clearTimers();
    this.cleanupLocal();
  }

  private clearTimers(): void {
    this.diag("timers.cleared", {
      hadFlushTimer: this.flushTimer !== null,
      hadSilenceTimer: this.silenceTimer !== null,
      hadElapsedTimer: this.elapsedTimer !== null,
      hadMaxDurationTimer: this.maxDurationTimer !== null,
    });
    if (this.flushTimer) clearInterval(this.flushTimer);
    if (this.silenceTimer) clearInterval(this.silenceTimer);
    if (this.elapsedTimer) clearInterval(this.elapsedTimer);
    if (this.maxDurationTimer) clearTimeout(this.maxDurationTimer);
    this.flushTimer = null;
    this.silenceTimer = null;
    this.elapsedTimer = null;
    this.maxDurationTimer = null;
  }

  private cleanupLocal(): void {
    this.diag("local_cleanup.started", {
      hadMixer: this.mixer !== null,
      hadRecorder: this.recorder !== null,
      hadUploader: this.uploader !== null,
      mediaRecorderState: this.recorder?.state ?? null,
    });
    this.mixer?.stop();
    this.mixer = null;
    const recorder = this.recorder;
    if (recorder) {
      // Detach handlers first so a stray `ondataavailable`/`onstop` firing
      // during/after `stop()` below can never reach a closed uploader or
      // re-enter engine logic (e.g. mid-restart).
      recorder.ondataavailable = null;
      recorder.onerror = null;
      recorder.onstart = null;
      recorder.onstop = null;
      if (recorder.state !== "inactive") {
        try {
          recorder.stop();
        } catch {
          // Best-effort — recorder may already be stopping/stopped.
        }
      }
    }
    this.recorder = null;
    this.uploader = null;
    // Reset per-session warning bookkeeping so a restarted/next recording
    // doesn't inherit a stale backpressure/silence snapshot from the one
    // that just ended.
    this.lastSilenceWarnings = [];
    this.backpressureWarning = null;
    this.lastDroppedChunks = 0;
    this.diag("local_cleanup.finished");
  }

  /**
   * `allowRetryOn409` is only set for the restart's own start attempt (see
   * `handleFirstChunkFailed`): the just-stopped previous recording's row may
   * still be transitioning server-side, so a 409 here can be transient. That
   * attempt gets exactly one retry, after `restartRetryDelayMs`, before the
   * 409 is treated as a real conflict.
   */
  private async callStartRoute(allowRetryOn409 = false): Promise<StartRouteResponse> {
    this.diag("start.route.request", { allowRetryOn409 });
    const res = await this.fetchImpl("/api/room/recording/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ meetingId: this.options.meetingId }),
    });
    this.diag("start.route.response", {
      status: res.status,
      statusText: res.statusText,
      ok: res.ok,
      responseUrl: res.url,
      responseHeaders: Object.fromEntries(res.headers.entries()),
    });
    if (res.status === 409) {
      if (allowRetryOn409 && !this.restartRetried) {
        this.restartRetried = true;
        this.diag("start.route.retry_scheduled", { delayMs: this.restartRetryDelayMs });
        await new Promise((resolve) => setTimeout(resolve, this.restartRetryDelayMs));
        return this.callStartRoute(false);
      }
      throw new Error("A recording is already in progress for this meeting.");
    }
    if (res.status === 403) throw new Error("You do not have permission to start a recording.");
    if (!res.ok) throw new Error(`Failed to start recording (status ${res.status}).`);
    const body = (await res.json()) as StartRouteResponse;
    this.diag("start.route.body", { ...body });
    return body;
  }

  private async callStopRoute(failureReason: "max-duration" | null = null): Promise<void> {
    try {
      // Finding 5 (client side): address the stop at the specific recording
      // this engine started, per the pinned server contract
      // (`{ meetingId, audioId?, failureReason? }` — a stale/terminal
      // audioId is idempotent success server-side). Omit the key entirely
      // rather than sending `audioId: null` when we somehow don't have one
      // (should not happen in practice — `start()` always sets it before
      // any stop call is reachable).
      const body: Record<string, unknown> = { meetingId: this.options.meetingId, failureReason };
      if (this.currentAudioId) body.audioId = this.currentAudioId;
      this.diag("stop.route.request", { body });
      const response = await this.fetchImpl("/api/room/recording/stop", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(body),
      });
      this.diag("stop.route.response", {
        status: response.status,
        statusText: response.statusText,
        ok: response.ok,
        responseUrl: response.url,
        responseHeaders: Object.fromEntries(response.headers.entries()),
      });
      if (!response.ok) {
        persistentError(
          "recorder.stop_failed",
          `Stop request returned status ${response.status}.`,
          {
            meetingId: this.options.meetingId,
            failureReason,
          },
        );
      }
    } catch (error) {
      this.diag("stop.route.failed", recordingErrorDetails(error));
      persistentError(
        "recorder.stop_failed",
        error instanceof Error ? error.message : String(error),
        { meetingId: this.options.meetingId, failureReason },
      );
      // Best-effort: local capture has already stopped; the server watchdog is the safety net.
    }
  }
}

/**
 * Finding 4 (audio_epic_open_bugs.md) / Ticket 14 acceptance ("any
 * teacher/admin may stop"): stops a specific ACTIVE recording on the server
 * directly, with no local `RecordingEngine` session involved at all. This is
 * for the case where the client clicking Stop is NOT the local recorder for
 * the meeting's currently active recording (a different teacher/admin
 * started it) — there is no engine instance to call `.stop()` on, only the
 * `audioId` the caller already has from the status/`recording_status` state
 * it's tracking. Uses the same pinned contract as `RecordingEngine`'s own
 * stop call (`{ meetingId, audioId }`), addressed at that specific
 * recording rather than "whatever is active for this meeting". The actual
 * recorder's browser tears down its local capture via the resulting
 * `recording_status` "stopped" broadcast (see `stopRemotely()` above).
 */
export async function stopActiveRecording(
  meetingId: string,
  audioId: string,
  fetchImpl: typeof fetch = browserFetch,
): Promise<void> {
  const response = await fetchImpl("/api/room/recording/stop", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "same-origin",
    body: JSON.stringify({ meetingId, audioId }),
  });
  if (!response.ok) {
    const message = `Failed to stop recording (status ${response.status}).`;
    // Reuses the existing "recorder.stop_failed" event kind (lib/logger.ts's
    // `ClientErrorEvent` union is out of this fix's file scope) — this is,
    // semantically, the same failure mode as the engine's own stop-route
    // call failing, just triggered from a client with no local session.
    persistentError("recorder.stop_failed", message, { meetingId, audioId });
    throw new Error(message);
  }
}
