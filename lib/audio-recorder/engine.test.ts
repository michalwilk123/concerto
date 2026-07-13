import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  createSilenceTracker,
  type EngineEvent,
  type MediaRecorderLike,
  nextRecorderState,
  pickRecorderMimeType,
  type RecorderMixerLike,
  type RecorderState,
  RecordingEngine,
  stopActiveRecording,
  tickSilenceTracker,
} from "./engine";
import type { RtkMeetingLike } from "./mixer";

// The restart-path tests below drive `RecordingEngine.start()`/`stop()` for
// real, so `pickRecorderMimeType()`'s default `MediaRecorder.isTypeSupported`
// check needs a global to read (there's no DOM in `bun test`). This doesn't
// affect the `createRecorder` test seam below, which bypasses `new
// MediaRecorder(...)` entirely.
(
  globalThis as unknown as { MediaRecorder: { isTypeSupported(type: string): boolean } }
).MediaRecorder = { isTypeSupported: () => true };

function fakeMeeting(): RtkMeetingLike {
  return {
    self: {
      name: "Teacher",
      audioTrack: null,
      audioEnabled: true,
      addListener: () => {},
      removeListener: () => {},
    },
    participants: {
      joined: {
        toArray: () => [],
        addListener: () => {},
        removeListener: () => {},
      },
    },
  };
}

/** Fake mixer: no real AudioContext/DOM required. */
class FakeMixer implements RecorderMixerLike {
  stopCalls = 0;
  contextState: RecorderMixerLike["contextState"] = "running";
  /** What `ensureResumed()` resolves with — defaults to mirroring `contextState`,
   * matching the real mixer (finding 8's suspended-context gate in engine.ts). */
  ensureResumedResult: RecorderMixerLike["contextState"] | null = null;
  start(): MediaStream {
    return {} as MediaStream;
  }
  stop(): void {
    this.stopCalls++;
  }
  getLevels() {
    return [];
  }
  getMixLevel() {
    return 1;
  }
  async ensureResumed(): ReturnType<RecorderMixerLike["ensureResumed"]> {
    return this.ensureResumedResult ?? this.contextState;
  }
}

/** Fake MediaRecorder: mimics the real lifecycle (start -> onstart, stop -> onstop)
 * closely enough to drive the engine's internal promises deterministically. */
class FakeRecorder implements MediaRecorderLike {
  state: MediaRecorderLike["state"] = "inactive";
  ondataavailable: MediaRecorderLike["ondataavailable"] = null;
  onerror: MediaRecorderLike["onerror"] = null;
  onstart: MediaRecorderLike["onstart"] = null;
  onstop: MediaRecorderLike["onstop"] = null;
  stopCalls = 0;
  requestDataCalls = 0;

  start(_timeslice?: number): void {
    this.state = "recording";
    this.onstart?.call(this as unknown as MediaRecorder, {} as Event);
  }
  stop(): void {
    this.stopCalls++;
    this.state = "inactive";
    this.onstop?.call(this as unknown as MediaRecorder, {} as Event);
  }
  requestData(): void {
    this.requestDataCalls++;
  }
}

/** Minimal fetch double: dispatches by whether the URL ends in /start or /stop,
 * consuming one scripted response per matching call (last one repeats). */
function makeFetch(script: {
  start: Array<{ status: number; body?: unknown }>;
  stop?: { status: number; body?: unknown };
}) {
  let startCalls = 0;
  let stopCalls = 0;
  const stopBodies: unknown[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    if (href.includes("/recording/start")) {
      const idx = Math.min(startCalls, script.start.length - 1);
      startCalls++;
      const entry = script.start[idx];
      return new Response(JSON.stringify(entry.body ?? {}), {
        status: entry.status,
        headers: { "Content-Type": "application/json" },
      });
    }
    stopCalls++;
    stopBodies.push(init?.body ? JSON.parse(String(init.body)) : null);
    const entry = script.stop ?? { status: 200, body: {} };
    return new Response(JSON.stringify(entry.body ?? {}), {
      status: entry.status,
      headers: { "Content-Type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return {
    fetchImpl,
    get startCalls() {
      return startCalls;
    },
    get stopCalls() {
      return stopCalls;
    },
    stopBodies,
  };
}

/** No-op tus factory: the upload never succeeds or fails on its own — these
 * tests drive failures directly via the engine's internal handler instead, so
 * the real network is never touched. */
const noopCreateUpload = () => ({ start: () => {} });

test("RecordingEngine invokes fetch without binding the engine as its receiver", async () => {
  let observedReceiver: unknown = "not-called";
  const fetchImpl = async function (this: unknown, url: string | URL | Request): Promise<Response> {
    observedReceiver = this;
    assert.equal(String(url), "/api/room/recording/start");
    return new Response(
      JSON.stringify({ audioId: "a1", recorderSessionId: "s1", uploadEndpoint: "/up" }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  } as typeof fetch;

  const engine = new RecordingEngine({
    meeting: fakeMeeting(),
    meetingId: "m1",
    onEvent: () => {},
    fetchImpl,
    createTusUpload: noopCreateUpload,
    createMixer: () => new FakeMixer(),
    createRecorder: () => new FakeRecorder(),
  });

  await engine.start();
  assert.equal(observedReceiver, undefined);
  engine.dispose();
});

async function waitUntil(fn: () => boolean, timeoutMs = 2000): Promise<void> {
  const startedAt = Date.now();
  while (!fn()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error("timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("state machine: idle -> starting -> recording -> stopping -> stopped -> idle-again", () => {
  let state: RecorderState = "idle";
  state = nextRecorderState(state, { type: "start-requested" });
  assert.equal(state, "starting");
  state = nextRecorderState(state, { type: "start-succeeded" });
  assert.equal(state, "recording");
  state = nextRecorderState(state, { type: "stop-requested" });
  assert.equal(state, "stopping");
  state = nextRecorderState(state, { type: "stopped" });
  assert.equal(state, "stopped");
  state = nextRecorderState(state, { type: "start-requested" });
  assert.equal(state, "starting");
});

test("state machine: start failure goes to failed, and can be retried from failed", () => {
  let state: RecorderState = "starting";
  state = nextRecorderState(state, { type: "start-failed" });
  assert.equal(state, "failed");
  state = nextRecorderState(state, { type: "start-requested" });
  assert.equal(state, "starting");
});

test("state machine: a fatal error mid-recording moves straight to failed", () => {
  let state: RecorderState = "recording";
  state = nextRecorderState(state, { type: "fatal-error" });
  assert.equal(state, "failed");
});

test("state machine: redundant events from an unrelated state are no-ops", () => {
  assert.equal(nextRecorderState("idle", { type: "stop-requested" }), "idle");
  assert.equal(nextRecorderState("recording", { type: "start-requested" }), "recording");
  assert.equal(nextRecorderState("idle", { type: "stopped" }), "idle");
});

test("2h client cap preserves max-duration as the server stop reason", async () => {
  const fetchStats = makeFetch({
    start: [
      { status: 200, body: { audioId: "a1", recorderSessionId: "s1", uploadEndpoint: "/up" } },
    ],
  });
  const engine = new RecordingEngine({
    meeting: fakeMeeting(),
    meetingId: "m1",
    onEvent: () => {},
    fetchImpl: fetchStats.fetchImpl,
    createTusUpload: noopCreateUpload,
    createMixer: () => new FakeMixer(),
    createRecorder: () => new FakeRecorder(),
    maxRecordingDurationMs: 5,
    stopDrainMinMs: 1,
    stopDrainMaxMs: 1,
  });

  await engine.start();
  await waitUntil(() => fetchStats.stopCalls === 1);

  assert.deepEqual(fetchStats.stopBodies, [
    { meetingId: "m1", audioId: "a1", failureReason: "max-duration" },
  ]);
});

// ─── Finding 5 (client side): stop always threads this session's own audioId ─

test("stop() sends the audioId this session's start response returned, not just meetingId", async () => {
  const fetchStats = makeFetch({
    start: [
      { status: 200, body: { audioId: "a1", recorderSessionId: "s1", uploadEndpoint: "/up" } },
    ],
  });
  const engine = new RecordingEngine({
    meeting: fakeMeeting(),
    meetingId: "m1",
    onEvent: () => {},
    fetchImpl: fetchStats.fetchImpl,
    createTusUpload: noopCreateUpload,
    createMixer: () => new FakeMixer(),
    createRecorder: () => new FakeRecorder(),
    stopDrainMinMs: 1,
    stopDrainMaxMs: 1,
  });

  await engine.start();
  await engine.stop();

  assert.equal(fetchStats.stopCalls, 1);
  assert.deepEqual(fetchStats.stopBodies, [
    { meetingId: "m1", audioId: "a1", failureReason: null },
  ]);
});

test("second-teacher-stops-via-server-audioId: stopActiveRecording posts { meetingId, audioId } with no local engine session involved", async () => {
  let capturedUrl: string | null = null;
  let capturedBody: unknown = null;
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    capturedUrl = String(url);
    capturedBody = init?.body ? JSON.parse(String(init.body)) : null;
    return new Response(JSON.stringify({}), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as unknown as typeof fetch;

  await stopActiveRecording("m1", "some-other-teachers-audio-id", fetchImpl);

  assert.equal(capturedUrl, "/api/room/recording/stop");
  assert.deepEqual(capturedBody, { meetingId: "m1", audioId: "some-other-teachers-audio-id" });
});

test("second-teacher-stops-via-server-audioId: a non-2xx response throws (so the caller can toast an error)", async () => {
  const fetchImpl = (async () =>
    new Response(JSON.stringify({}), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    })) as unknown as typeof fetch;

  await assert.rejects(() => stopActiveRecording("m1", "a1", fetchImpl));
});

// ─── Finding 7: local-only (remote-initiated) stop ──────────────────────────

test("stopRemotely: local-only teardown never re-calls /stop and swallows the uploader's now-expected irrecoverable error", async () => {
  const recorders: FakeRecorder[] = [];
  const mixers: FakeMixer[] = [];
  const fetchStats = makeFetch({
    start: [
      { status: 200, body: { audioId: "a1", recorderSessionId: "s1", uploadEndpoint: "/up" } },
    ],
  });
  const events: EngineEvent[] = [];

  const engine = new RecordingEngine({
    meeting: fakeMeeting(),
    meetingId: "m1",
    onEvent: (e) => events.push(e),
    fetchImpl: fetchStats.fetchImpl,
    createTusUpload: noopCreateUpload,
    createMixer: () => {
      const m = new FakeMixer();
      mixers.push(m);
      return m;
    },
    createRecorder: () => {
      const r = new FakeRecorder();
      recorders.push(r);
      return r;
    },
  });

  await engine.start();
  const recorder = recorders[0];
  const mixer = mixers[0];

  (engine as unknown as { stopRemotely(): void }).stopRemotely();

  assert.equal(fetchStats.stopCalls, 0, "must never re-POST /stop for a server-initiated stop");
  assert.equal(recorder.stopCalls, 1, "local MediaRecorder must still be stopped");
  assert.equal(mixer.stopCalls, 1, "local mixer must still be stopped");

  const stateEvents = events
    .filter((e) => e.kind === "state")
    .map((e) => (e as { state: string }).state);
  assert.ok(stateEvents.includes("stopped"));

  // A stray in-flight PATCH response (now a 410, since the server already
  // finalized this recording) arriving after stopRemotely() must not surface
  // as a misleading "upload failed" toast.
  events.length = 0;
  (
    engine as unknown as { handleIrrecoverableError(message: string): void }
  ).handleIrrecoverableError("410 Gone");
  assert.equal(events.length, 0, "no error event for expected post-stop upload fallout");

  // Same suppression applies to a stray first-chunk-failed callback.
  (engine as unknown as { handleFirstChunkFailed(message: string): void }).handleFirstChunkFailed(
    "connection refused",
  );
  assert.equal(events.length, 0);
});

test("stopRemotely: a no-op on an already-idle engine (never started)", () => {
  const events: EngineEvent[] = [];
  const engine = new RecordingEngine({
    meeting: fakeMeeting(),
    meetingId: "m1",
    onEvent: (e) => events.push(e),
  });

  (engine as unknown as { stopRemotely(): void }).stopRemotely();
  assert.equal(events.length, 0, "idle -> stop-requested is a no-op transition, nothing to emit");
});

// ─── Finding 10: remote stop concurrent with a local stop() mid-drain ───────

test("stopRemotely: is effective even while a local stop() is already 'stopping' (not a no-op)", async () => {
  const recorders: FakeRecorder[] = [];
  const mixers: FakeMixer[] = [];
  const fetchStats = makeFetch({
    start: [
      { status: 200, body: { audioId: "a1", recorderSessionId: "s1", uploadEndpoint: "/up" } },
    ],
  });
  const events: EngineEvent[] = [];

  const engine = new RecordingEngine({
    meeting: fakeMeeting(),
    meetingId: "m1",
    onEvent: (e) => events.push(e),
    fetchImpl: fetchStats.fetchImpl,
    createTusUpload: noopCreateUpload,
    createMixer: () => {
      const m = new FakeMixer();
      mixers.push(m);
      return m;
    },
    createRecorder: () => {
      const r = new FakeRecorder();
      recorders.push(r);
      return r;
    },
    stopDrainMinMs: 1,
    stopDrainMaxMs: 1,
  });

  await engine.start();

  // Start a local stop() (as if the actual recorder clicked Stop) but don't
  // await it yet — while it's mid-flight (already "stopping"), a REMOTE stop
  // (a different admin/teacher's Stop click reaching the server first)
  // arrives via `stopRemotely()`. Before the fix, `stop-requested` was a
  // no-op transition from "stopping", so `stopRemotely()` did nothing here.
  const stopPromise = engine.stop();
  (engine as unknown as { stopRemotely(): void }).stopRemotely();

  await stopPromise;

  const stateEvents = events
    .filter((e) => e.kind === "state")
    .map((e) => (e as { state: string }).state);
  assert.ok(
    stateEvents.includes("stopped"),
    "the concurrent remote stop must still reach 'stopped'",
  );
  assert.equal(
    events.filter((e) => e.kind === "error").length,
    0,
    "no misleading error for a clean concurrent remote stop",
  );
});

test("stopRemotely: mid-drain (uploader already awaited by the local stop()) suppresses the pending-bytes-lost error, not just the state no-op", async () => {
  const recorders: FakeRecorder[] = [];
  const fetchStats = makeFetch({
    start: [
      { status: 200, body: { audioId: "a1", recorderSessionId: "s1", uploadEndpoint: "/up" } },
    ],
  });
  const events: EngineEvent[] = [];

  const engine = new RecordingEngine({
    meeting: fakeMeeting(),
    meetingId: "m1",
    onEvent: (e) => events.push(e),
    fetchImpl: fetchStats.fetchImpl,
    // Never accepts any bytes (no onChunkComplete/onSuccess ever fires), so
    // `uploader.pendingBytes` stays > 0 for as long as the drain runs —
    // exactly the condition the old code reported as an "upload failed"-ish
    // error, unconditionally.
    createTusUpload: noopCreateUpload,
    createMixer: () => new FakeMixer(),
    createRecorder: () => {
      const r = new FakeRecorder();
      recorders.push(r);
      return r;
    },
    stopDrainMinMs: 20,
    stopDrainMaxMs: 20,
  });

  await engine.start();
  // Enqueue a chunk so there is real outstanding `pendingBytes` when the
  // drain eventually gives up.
  recorders[0].ondataavailable?.call(
    recorders[0] as unknown as MediaRecorder,
    {
      data: { size: 1024 },
    } as unknown as BlobEvent,
  );

  const stopPromise = engine.stop();
  // Let the local stop() actually progress into `await uploader.finish(...)`
  // (past the recorder-stop microtask) before the remote stop arrives — the
  // harder race than the previous test, where `stopRemotely()`'s own
  // `cleanupLocal()` would otherwise have nulled `this.uploader` before the
  // local stop() ever reached its drain step.
  await Promise.resolve();
  await Promise.resolve();
  (engine as unknown as { stopRemotely(): void }).stopRemotely();

  await stopPromise;

  const errorEvents = events.filter((e) => e.kind === "error");
  assert.deepEqual(
    errorEvents,
    [],
    "the pending-bytes-lost notice must be suppressed once a remote stop has fired, not surfaced as an error",
  );
  const stateEvents = events
    .filter((e) => e.kind === "state")
    .map((e) => (e as { state: string }).state);
  assert.ok(stateEvents.includes("stopped"));
});

test("mimeType negotiation: prefers opus, falls back to plain webm, then null", () => {
  assert.equal(
    pickRecorderMimeType((t) => t === "audio/webm;codecs=opus"),
    "audio/webm;codecs=opus",
  );
  assert.equal(
    pickRecorderMimeType((t) => t === "audio/webm"),
    "audio/webm",
  );
  assert.equal(
    pickRecorderMimeType(() => false),
    null,
  );
});

test("silence debouncing: a participant must be silent for several ticks before warning, and it self-clears", () => {
  const counts = createSilenceTracker();
  const levelsFor = (level: number, enabled = true) => [
    { participantId: "alice", name: "Alice", level, enabled },
  ];

  // First three silent ticks: not yet sustained enough to warn.
  assert.deepEqual(
    tickSilenceTracker(counts, { levels: levelsFor(0), mixLevel: 0.5, contextState: "running" }, 4),
    [],
  );
  assert.deepEqual(
    tickSilenceTracker(counts, { levels: levelsFor(0), mixLevel: 0.5, contextState: "running" }, 4),
    [],
  );
  assert.deepEqual(
    tickSilenceTracker(counts, { levels: levelsFor(0), mixLevel: 0.5, contextState: "running" }, 4),
    [],
  );

  // Fourth consecutive silent tick crosses the threshold.
  const warned = tickSilenceTracker(
    counts,
    { levels: levelsFor(0), mixLevel: 0.5, contextState: "running" },
    4,
  );
  assert.deepEqual(warned, [{ kind: "participant-silent", participantName: "Alice" }]);

  // Level recovers: the warning clears on the very next tick (self-clearing).
  const cleared = tickSilenceTracker(
    counts,
    { levels: levelsFor(0.8), mixLevel: 0.5, contextState: "running" },
    4,
  );
  assert.deepEqual(cleared, []);
});

test("silence debouncing: a muted participant never triggers a silence warning", () => {
  const counts = createSilenceTracker();
  for (let i = 0; i < 10; i++) {
    const warnings = tickSilenceTracker(
      counts,
      {
        levels: [{ participantId: "alice", name: "Alice", level: 0, enabled: false }],
        mixLevel: 0.5,
        contextState: "running",
      },
      4,
    );
    assert.deepEqual(warnings, []);
  }
});

test("silence debouncing: whole-mix silence and context suspension are also surfaced", () => {
  const counts = createSilenceTracker();
  for (let i = 0; i < 3; i++) {
    tickSilenceTracker(counts, { levels: [], mixLevel: 0, contextState: "running" }, 4);
  }
  const warnings = tickSilenceTracker(
    counts,
    { levels: [], mixLevel: 0, contextState: "suspended" },
    4,
  );
  assert.ok(warnings.some((w) => w.kind === "mix-silent"));
  assert.ok(warnings.some((w) => w.kind === "context-suspended"));
});

test("silence debouncing: a participant who leaves stops being tracked (no stale warnings)", () => {
  const counts = createSilenceTracker();
  for (let i = 0; i < 4; i++) {
    tickSilenceTracker(
      counts,
      {
        levels: [{ participantId: "alice", name: "Alice", level: 0, enabled: true }],
        mixLevel: 0.5,
        contextState: "running",
      },
      4,
    );
  }
  assert.equal(counts.participants.has("alice"), true);
  tickSilenceTracker(counts, { levels: [], mixLevel: 0.5, contextState: "running" }, 4);
  assert.equal(counts.participants.has("alice"), false);
});

// ─── Restart path (first-chunk failure) ─────────────────────────────────────

test("restart path: the old MediaRecorder is stopped exactly once, its handlers are detached, and a fresh recorder/mixer is used for the restarted session", async () => {
  const mixers: FakeMixer[] = [];
  const recorders: FakeRecorder[] = [];
  const fetchStats = makeFetch({
    start: [
      { status: 200, body: { audioId: "a1", recorderSessionId: "s1", uploadEndpoint: "/up" } },
      { status: 200, body: { audioId: "a2", recorderSessionId: "s2", uploadEndpoint: "/up" } },
    ],
  });
  const events: EngineEvent[] = [];

  const engine = new RecordingEngine({
    meeting: fakeMeeting(),
    meetingId: "m1",
    onEvent: (e) => events.push(e),
    fetchImpl: fetchStats.fetchImpl,
    createTusUpload: noopCreateUpload,
    createMixer: () => {
      const m = new FakeMixer();
      mixers.push(m);
      return m;
    },
    createRecorder: () => {
      const r = new FakeRecorder();
      recorders.push(r);
      return r;
    },
  });

  await engine.start();
  assert.equal(recorders.length, 1);
  assert.equal(mixers.length, 1);
  const firstRecorder = recorders[0];
  const firstMixer = mixers[0];
  assert.equal(firstRecorder.state, "recording");

  // Simulate the uploader discovering that the first chunk never made it —
  // this is what drives the engine's auto-restart.
  (engine as unknown as { handleFirstChunkFailed(message: string): void }).handleFirstChunkFailed(
    "connection refused",
  );

  await waitUntil(() => recorders.length === 2);

  // Old recorder: stopped exactly once, and every handler detached so it can
  // never call back into the (now-replaced) uploader or engine again.
  assert.equal(firstRecorder.stopCalls, 1);
  assert.equal(firstRecorder.ondataavailable, null);
  assert.equal(firstRecorder.onerror, null);
  assert.equal(firstRecorder.onstart, null);
  assert.equal(firstRecorder.onstop, null);
  // Old mixer: stopped exactly once too.
  assert.equal(firstMixer.stopCalls, 1);

  // A fresh recorder/mixer pair now backs the restarted session.
  const secondRecorder = recorders[1];
  assert.notEqual(secondRecorder, firstRecorder);
  assert.equal(secondRecorder.state, "recording");
  assert.equal(mixers.length, 2);

  assert.equal(fetchStats.startCalls, 2);
  assert.equal(fetchStats.stopCalls, 1);

  const stateEvents = events
    .filter((e) => e.kind === "state")
    .map((e) => (e as { state: string }).state);
  // Restarted cleanly into recording, without ending up in "failed".
  assert.ok(stateEvents.includes("recording"));
  assert.equal(stateEvents.includes("failed"), false);
});

test("restart path: a transient 409 on the restart's own start call is retried once, after which the session recovers", async () => {
  const recorders: FakeRecorder[] = [];
  const fetchStats = makeFetch({
    start: [
      { status: 200, body: { audioId: "a1", recorderSessionId: "s1", uploadEndpoint: "/up" } },
      { status: 409 }, // restart's first attempt: previous row still releasing
      { status: 200, body: { audioId: "a2", recorderSessionId: "s2", uploadEndpoint: "/up" } },
    ],
  });
  const events: EngineEvent[] = [];

  const engine = new RecordingEngine({
    meeting: fakeMeeting(),
    meetingId: "m1",
    onEvent: (e) => events.push(e),
    fetchImpl: fetchStats.fetchImpl,
    createTusUpload: noopCreateUpload,
    restartRetryDelayMs: 10,
    createMixer: () => new FakeMixer(),
    createRecorder: () => {
      const r = new FakeRecorder();
      recorders.push(r);
      return r;
    },
  });

  await engine.start();
  assert.equal(recorders.length, 1);

  (engine as unknown as { handleFirstChunkFailed(message: string): void }).handleFirstChunkFailed(
    "connection refused",
  );

  await waitUntil(() => recorders.length === 2, 3000);

  assert.equal(recorders[1].state, "recording");
  assert.equal(fetchStats.startCalls, 3); // original + failed restart attempt + one retry
  const errorEvents = events.filter((e) => e.kind === "error");
  assert.equal(errorEvents.length, 0); // the transient 409 never surfaced as a user-facing error
  const stateEvents = events
    .filter((e) => e.kind === "state")
    .map((e) => (e as { state: string }).state);
  assert.equal(stateEvents.includes("failed"), false);
});

test("restart path: if the retried restart attempt also gets a 409, the engine gives up (exactly one retry, then failure)", async () => {
  const fetchStats = makeFetch({
    start: [
      { status: 200, body: { audioId: "a1", recorderSessionId: "s1", uploadEndpoint: "/up" } },
      { status: 409 },
      { status: 409 },
    ],
  });
  const events: EngineEvent[] = [];

  const engine = new RecordingEngine({
    meeting: fakeMeeting(),
    meetingId: "m1",
    onEvent: (e) => events.push(e),
    fetchImpl: fetchStats.fetchImpl,
    createTusUpload: noopCreateUpload,
    restartRetryDelayMs: 10,
    createMixer: () => new FakeMixer(),
    createRecorder: () => new FakeRecorder(),
  });

  await engine.start();

  (engine as unknown as { handleFirstChunkFailed(message: string): void }).handleFirstChunkFailed(
    "connection refused",
  );

  await waitUntil(() => events.some((e) => e.kind === "state" && e.state === "failed"), 3000);

  // Exactly two start-route calls for the restart (the failing attempt + its
  // one retry) on top of the original start — never a second retry.
  assert.equal(fetchStats.startCalls, 3);
  const errorEvents = events.filter((e) => e.kind === "error") as Array<{ message: string }>;
  assert.ok(errorEvents.some((e) => e.message.includes("already in progress")));
});
