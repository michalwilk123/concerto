import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  AudioMixer,
  type MixerAnalyserNode,
  type MixerAudioContext,
  type ParkedAudioElement,
  type RtkAudioUpdatePayload,
  type RtkMeetingLike,
  type RtkParticipantLike,
  type RtkScreenShareUpdatePayload,
} from "./mixer";

type Track = { id: string };

function fakeTrack(id: string): Track {
  return { id };
}

class FakeAnalyser implements MixerAnalyserNode {
  fftSize = 2048;
  connectCalls = 0;
  disconnectCalls = 0;
  connect(): void {
    this.connectCalls++;
  }
  disconnect(): void {
    this.disconnectCalls++;
  }
  getByteTimeDomainData(array: Uint8Array): void {
    array.fill(128); // silence by default
  }
}

class FakeAudioContextHarness {
  state: "suspended" | "running" | "closed" = "running";
  trackSourcesCreated: { track: Track; disconnectCalls: number }[] = [];
  parkedElements: FakeParkedAudioElement[] = [];
  resumeCalls = 0;
  /** When set, `resume()` rejects instead of flipping state to "running". */
  resumeShouldFail = false;

  ctx: MixerAudioContext = {
    get state() {
      return harness.state;
    },
    createTrackSource: (track: unknown) => {
      const entry = { track: track as Track, disconnectCalls: 0 };
      harness.trackSourcesCreated.push(entry);
      return {
        connect: () => {},
        disconnect: () => {
          entry.disconnectCalls++;
        },
      };
    },
    createMediaStreamDestination: () => ({
      stream: {} as MediaStream,
      connect: () => {},
      disconnect: () => {},
    }),
    createAnalyser: () => new FakeAnalyser(),
    createGain: () => ({ connect: () => {}, disconnect: () => {} }),
    resume: async () => {
      harness.resumeCalls++;
      if (harness.resumeShouldFail) throw new Error("resume rejected");
      harness.state = "running";
    },
    close: async () => {},
  };
}
let harness: FakeAudioContextHarness;

class FakeParkedAudioElement implements ParkedAudioElement {
  attachedTrack: Track | null = null;
  detached = false;
  attachTrack(track: unknown): void {
    this.attachedTrack = track as Track;
  }
  detach(): void {
    this.detached = true;
  }
}

/** Simple generic emitter, used only for the participant map's own
 * `participantJoined`/`participantLeft` events (a single payload shape). */
class FakeGenericEmitter<TPayload> {
  private listeners = new Map<string, Set<(payload: TPayload) => void>>();
  addListener(event: string, cb: (payload: TPayload) => void): void {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)?.add(cb);
  }
  removeListener(event: string, cb: (payload: TPayload) => void): void {
    this.listeners.get(event)?.delete(cb);
  }
  emit(event: string, payload: TPayload): void {
    for (const cb of this.listeners.get(event) ?? []) cb(payload);
  }
  listenerCount(event: string): number {
    return this.listeners.get(event)?.size ?? 0;
  }
}

/** Fake event emitter for `RtkParticipantLike`/`RtkSelfLike`: overloaded
 * `addListener`/`removeListener` matching mixer.ts's `RtkEventTarget`, since
 * real RTK participants/self emit at least two distinct event shapes
 * (`audioUpdate`, `screenShareUpdate`) off the same object. */
class FakeRtkEventTarget {
  private listeners = new Map<string, Set<(payload: unknown) => void>>();
  addListener(event: "audioUpdate", cb: (payload: RtkAudioUpdatePayload) => void): void;
  addListener(event: "screenShareUpdate", cb: (payload: RtkScreenShareUpdatePayload) => void): void;
  addListener(event: string, cb: (payload: never) => void): void {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)?.add(cb as (payload: unknown) => void);
  }
  removeListener(event: "audioUpdate", cb: (payload: RtkAudioUpdatePayload) => void): void;
  removeListener(
    event: "screenShareUpdate",
    cb: (payload: RtkScreenShareUpdatePayload) => void,
  ): void;
  removeListener(event: string, cb: (payload: never) => void): void {
    this.listeners.get(event)?.delete(cb as (payload: unknown) => void);
  }
  emit(event: string, payload: unknown): void {
    for (const cb of this.listeners.get(event) ?? []) cb(payload);
  }
  listenerCount(event: string): number {
    return this.listeners.get(event)?.size ?? 0;
  }
}

class FakeParticipant extends FakeRtkEventTarget implements RtkParticipantLike {
  screenShareEnabled = false;
  screenShareTracks: { audio?: MediaStreamTrack | null; video?: MediaStreamTrack | null } = {};

  constructor(
    public id: string,
    public name: string,
    public audioTrack: MediaStreamTrack | null,
    public audioEnabled = true,
  ) {
    super();
  }
}

class FakeParticipantMap {
  private participants: FakeParticipant[] = [];
  private listeners = new FakeGenericEmitter<RtkParticipantLike>();
  toArray(): RtkParticipantLike[] {
    return this.participants;
  }
  /** Adds a participant and fires `participantJoined` — mirrors a rejoin with
   * a reused ID too, since real RTK doesn't guarantee a `participantLeft` for
   * the stale object first (finding 12). */
  add(p: FakeParticipant): void {
    this.participants.push(p);
    this.listeners.emit("participantJoined", p);
  }
  remove(id: string): void {
    const p = this.participants.find((x) => x.id === id);
    this.participants = this.participants.filter((x) => x.id !== id);
    if (p) this.listeners.emit("participantLeft", p);
  }
  addListener(event: string, cb: (p: RtkParticipantLike) => void): void {
    this.listeners.addListener(event, cb);
  }
  removeListener(event: string, cb: (p: RtkParticipantLike) => void): void {
    this.listeners.removeListener(event, cb);
  }
}

function createFakeMeeting(): {
  meeting: RtkMeetingLike;
  self: FakeParticipant;
  participantsMap: FakeParticipantMap;
} {
  const self = new FakeParticipant(
    "self-1",
    "Teacher",
    fakeTrack("self-track") as unknown as MediaStreamTrack,
  );
  const participantsMap = new FakeParticipantMap();
  const meeting: RtkMeetingLike = {
    self,
    participants: { joined: participantsMap },
  };
  return { meeting, self, participantsMap };
}

function newMixer(meeting: RtkMeetingLike): AudioMixer {
  harness = new FakeAudioContextHarness();
  return new AudioMixer(meeting, {
    createAudioContext: () => harness.ctx,
    createParkedAudioElement: () => {
      const el = new FakeParkedAudioElement();
      harness.parkedElements.push(el);
      return el;
    },
  });
}

test("mixer: attaches self and already-joined remote participants on start", () => {
  const { meeting, participantsMap } = createFakeMeeting();
  const alice = new FakeParticipant(
    "alice",
    "Alice",
    fakeTrack("alice-track") as unknown as MediaStreamTrack,
  );
  participantsMap.add(alice);

  const mixer = newMixer(meeting);
  mixer.start();

  const levels = mixer.getLevels();
  const ids = levels.map((l) => l.participantId).sort();
  assert.deepEqual(ids, ["alice", "self"]);
  // Only alice (remote) gets parked; self does not (GR1 is remote-only).
  assert.equal(harness.parkedElements.length, 1);
  assert.equal(harness.parkedElements[0]?.attachedTrack?.id, "alice-track");
});

test("mixer: late joiner is attached dynamically (GR2)", () => {
  const { meeting, participantsMap } = createFakeMeeting();
  const mixer = newMixer(meeting);
  mixer.start();
  assert.equal(mixer.getLevels().length, 1); // just self so far

  const bob = new FakeParticipant(
    "bob",
    "Bob",
    fakeTrack("bob-track") as unknown as MediaStreamTrack,
  );
  participantsMap.add(bob);

  const ids = mixer
    .getLevels()
    .map((l) => l.participantId)
    .sort();
  assert.deepEqual(ids, ["bob", "self"]);
});

test("mixer: participant leaving is detached and its parked element cleaned up", () => {
  const { meeting, participantsMap } = createFakeMeeting();
  const alice = new FakeParticipant(
    "alice",
    "Alice",
    fakeTrack("alice-track") as unknown as MediaStreamTrack,
  );
  participantsMap.add(alice);
  const mixer = newMixer(meeting);
  mixer.start();

  participantsMap.remove("alice");

  assert.equal(
    mixer.getLevels().some((l) => l.participantId === "alice"),
    false,
  );
  assert.equal(harness.parkedElements[0]?.detached, true);
});

test("mixer: track replacement (reconnect/device change) re-attaches instead of no-op", () => {
  const { meeting, participantsMap, self: _self } = createFakeMeeting();
  const alice = new FakeParticipant(
    "alice",
    "Alice",
    fakeTrack("track-a") as unknown as MediaStreamTrack,
  );
  participantsMap.add(alice);
  const mixer = newMixer(meeting);
  mixer.start();

  assert.equal(harness.trackSourcesCreated.length, 2); // self + alice
  const firstAliceSource = harness.trackSourcesCreated[1];

  // Simulate RTK delivering a brand-new track object for the same participant (reconnect).
  alice.emit("audioUpdate", {
    audioEnabled: true,
    audioTrack: fakeTrack("track-b") as unknown as MediaStreamTrack,
  });

  assert.equal(harness.trackSourcesCreated.length, 3); // a new source node was created
  assert.equal(firstAliceSource?.disconnectCalls, 1); // old one was torn down
  const levels = mixer.getLevels();
  assert.equal(levels.find((l) => l.participantId === "alice")?.participantId, "alice");
  assert.equal(harness.parkedElements[0]?.detached, true); // old parked element cleaned up
  assert.equal(harness.parkedElements[1]?.attachedTrack?.id, "track-b");
});

test("mixer: mute/unmute with the same track object does not rewire the graph", () => {
  const { meeting, participantsMap } = createFakeMeeting();
  const alice = new FakeParticipant(
    "alice",
    "Alice",
    fakeTrack("track-a") as unknown as MediaStreamTrack,
  );
  participantsMap.add(alice);
  const mixer = newMixer(meeting);
  mixer.start();

  const countBefore = harness.trackSourcesCreated.length;
  alice.emit("audioUpdate", { audioEnabled: false, audioTrack: alice.audioTrack });
  assert.equal(harness.trackSourcesCreated.length, countBefore); // no rewiring
  assert.equal(mixer.getLevels().find((l) => l.participantId === "alice")?.enabled, false);

  alice.emit("audioUpdate", { audioEnabled: true, audioTrack: alice.audioTrack });
  assert.equal(harness.trackSourcesCreated.length, countBefore);
  assert.equal(mixer.getLevels().find((l) => l.participantId === "alice")?.enabled, true);
});

test("mixer: self mute/unmute (self events) behaves the same way as remote", () => {
  const { meeting, self } = createFakeMeeting();
  const mixer = newMixer(meeting);
  mixer.start();

  self.emit("audioUpdate", { audioEnabled: false, audioTrack: self.audioTrack });
  assert.equal(mixer.getLevels().find((l) => l.participantId === "self")?.enabled, false);
  // Self is never parked in a muted <audio> element (GR1 is remote-only).
  assert.equal(harness.parkedElements.length, 0);
});

test("mixer: stop() tears down all nodes, parked elements, and listeners", () => {
  const { meeting, participantsMap, self } = createFakeMeeting();
  const alice = new FakeParticipant(
    "alice",
    "Alice",
    fakeTrack("track-a") as unknown as MediaStreamTrack,
  );
  participantsMap.add(alice);
  const mixer = newMixer(meeting);
  mixer.start();

  mixer.stop();

  assert.equal(mixer.getLevels().length, 0);
  assert.equal(harness.parkedElements[0]?.detached, true);
  assert.equal(self.listenerCount("audioUpdate"), 0);
  assert.equal(alice.listenerCount("audioUpdate"), 0);
});

test("mixer: contextState reflects the underlying context and is 'unknown' before start", () => {
  const { meeting } = createFakeMeeting();
  const mixer = newMixer(meeting);
  assert.equal(mixer.contextState, "unknown");
  mixer.start();
  assert.equal(mixer.contextState, "running");
  harness.state = "suspended";
  assert.equal(mixer.contextState, "suspended");
});

// ─── Screen-share audio (finding 1) ─────────────────────────────────────────

test("mixer: a participant's screen-share audio is mixed in and remote-parked like mic audio", () => {
  const { meeting, participantsMap } = createFakeMeeting();
  const alice = new FakeParticipant(
    "alice",
    "Alice",
    fakeTrack("alice-mic") as unknown as MediaStreamTrack,
  );
  participantsMap.add(alice);
  const mixer = newMixer(meeting);
  mixer.start();

  assert.equal(mixer.getLevels().length, 2); // self + alice-mic
  const parkedBefore = harness.parkedElements.length;

  const screenShareTrack = fakeTrack("alice-screen-audio") as unknown as MediaStreamTrack;
  const payload: RtkScreenShareUpdatePayload = {
    screenShareEnabled: true,
    screenShareTracks: { audio: screenShareTrack, video: undefined },
  };
  alice.emit("screenShareUpdate", payload);

  const levels = mixer.getLevels();
  assert.equal(levels.length, 3); // self + alice-mic + alice-screen-share
  const screenLevel = levels.find((l) => l.participantId.includes("screen"));
  assert.ok(screenLevel, "expected a distinct screen-share mix entry");
  assert.ok(screenLevel?.name.includes("screen share"));
  // Remote screen-share audio gets the same GR1 muted-parking treatment as remote mic audio.
  assert.equal(harness.parkedElements.length, parkedBefore + 1);
  assert.equal(harness.parkedElements.at(-1)?.attachedTrack?.id, "alice-screen-audio");
});

test("mixer: self's screen-share audio is mixed but never parked (GR1 is remote-only)", () => {
  const { meeting, self } = createFakeMeeting();
  const mixer = newMixer(meeting);
  mixer.start();
  assert.equal(mixer.getLevels().length, 1); // just self mic so far

  const screenShareTrack = fakeTrack("self-screen-audio") as unknown as MediaStreamTrack;
  self.emit("screenShareUpdate", {
    screenShareEnabled: true,
    screenShareTracks: { audio: screenShareTrack },
  } satisfies RtkScreenShareUpdatePayload);

  const levels = mixer.getLevels();
  assert.equal(levels.length, 2); // self mic + self screen-share
  assert.equal(harness.parkedElements.length, 0); // never parked — it's a local capture track
});

test("mixer: screen-share stopping (no track) removes its mix entry", () => {
  const { meeting, participantsMap } = createFakeMeeting();
  const alice = new FakeParticipant(
    "alice",
    "Alice",
    fakeTrack("alice-mic") as unknown as MediaStreamTrack,
  );
  participantsMap.add(alice);
  const mixer = newMixer(meeting);
  mixer.start();

  alice.emit("screenShareUpdate", {
    screenShareEnabled: true,
    screenShareTracks: { audio: fakeTrack("alice-screen-audio") as unknown as MediaStreamTrack },
  } satisfies RtkScreenShareUpdatePayload);
  assert.equal(mixer.getLevels().length, 3);

  alice.emit("screenShareUpdate", {
    screenShareEnabled: false,
    screenShareTracks: {},
  } satisfies RtkScreenShareUpdatePayload);

  const levels = mixer.getLevels();
  assert.equal(levels.length, 2); // screen-share entry gone; self + alice-mic remain
  assert.equal(
    levels.some((l) => l.participantId.includes("screen")),
    false,
  );
});

// ─── Rejoin-same-ID listener leak (finding 12) ──────────────────────────────

test("mixer: rejoin with the same participant ID fully detaches the stale object before wiring the new one", () => {
  const { meeting, participantsMap } = createFakeMeeting();
  const aliceOld = new FakeParticipant(
    "alice",
    "Alice",
    fakeTrack("track-old") as unknown as MediaStreamTrack,
  );
  participantsMap.add(aliceOld);
  const mixer = newMixer(meeting);
  mixer.start();

  assert.equal(aliceOld.listenerCount("audioUpdate"), 1);
  const parkedForOld = harness.parkedElements.at(-1);
  assert.equal(parkedForOld?.detached, false);

  // Simulate a reconnect that reuses the same participant ID but hands back a
  // brand-new object — without RTK ever emitting `participantLeft` for the
  // old one (the exact scenario finding 12 describes).
  const aliceNew = new FakeParticipant(
    "alice",
    "Alice",
    fakeTrack("track-new") as unknown as MediaStreamTrack,
  );
  participantsMap.add(aliceNew);

  // The stale object's listener must be gone — otherwise it can keep
  // rewiring the mixer onto a detached track for the rest of the page's life.
  assert.equal(aliceOld.listenerCount("audioUpdate"), 0);
  assert.equal(aliceNew.listenerCount("audioUpdate"), 1);
  // Its parked element (for the old track) was torn down, not leaked.
  assert.equal(parkedForOld?.detached, true);

  // The mix now reflects only the new object's track.
  const levels = mixer.getLevels();
  assert.equal(levels.filter((l) => l.participantId === "alice").length, 1);
  assert.equal(harness.parkedElements.at(-1)?.attachedTrack?.id, "track-new");

  // Proof the stale object is truly inert: emitting on it does nothing further.
  const trackSourcesBefore = harness.trackSourcesCreated.length;
  aliceOld.emit("audioUpdate", {
    audioEnabled: true,
    audioTrack: fakeTrack("track-old-2") as unknown as MediaStreamTrack,
  });
  assert.equal(harness.trackSourcesCreated.length, trackSourcesBefore);
});

// ─── Suspended AudioContext (finding 8) ─────────────────────────────────────

test("mixer: ensureResumed() resolves the current state without resuming again when already running", async () => {
  const { meeting } = createFakeMeeting();
  const mixer = newMixer(meeting);
  // `start()` itself already fires an immediate best-effort `resume()` (finding
  // 8's "attempt resume() immediately at start"); capture that baseline so
  // this test isolates `ensureResumed()`'s own behavior.
  mixer.start();
  const callsAfterStart = harness.resumeCalls;
  assert.equal(harness.state, "running");

  const state = await mixer.ensureResumed();
  assert.equal(state, "running");
  assert.equal(harness.resumeCalls, callsAfterStart); // no redundant resume() call
});

test("mixer: ensureResumed() attempts resume() when suspended and reports the resulting state", async () => {
  const { meeting } = createFakeMeeting();
  const mixer = newMixer(meeting);
  mixer.start();
  const callsAfterStart = harness.resumeCalls;
  harness.state = "suspended";

  const state = await mixer.ensureResumed();
  assert.equal(harness.resumeCalls, callsAfterStart + 1);
  assert.equal(state, "running"); // the fake's resume() flips state to "running"
});

test("mixer: ensureResumed() reports 'suspended' when resume() fails to bring the context up", async () => {
  const { meeting } = createFakeMeeting();
  const mixer = newMixer(meeting);
  mixer.start();
  const callsAfterStart = harness.resumeCalls;
  harness.state = "suspended";
  harness.resumeShouldFail = true;

  const state = await mixer.ensureResumed();
  assert.equal(harness.resumeCalls, callsAfterStart + 1);
  assert.equal(state, "suspended");
});
