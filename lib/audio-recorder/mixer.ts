/**
 * lib/audio-recorder/mixer.ts
 *
 * WebAudio mixer that combines the recorder's own microphone leg with every
 * remote participant's audio track from an RTK meeting into a single
 * MediaStream suitable for MediaRecorder.
 *
 * Implements the three mandatory guard-rails from
 * ticket12_architecture_drafts.md ("Draft 2 (CHOSEN)"):
 *  - GR1: every REMOTE track is parked on a muted <audio> element (Chrome
 *    silence bug, w3c/webrtc-pc#2564) for as long as it is in the mix. The
 *    initial `play()` is retried once on failure (autoplay can be transiently
 *    blocked before any user gesture); a still-failing retry is `console.warn`ed
 *    rather than silently swallowed (code-review finding 8).
 *  - GR2: the mixer rewires itself on RTK's own `audioUpdate` /
 *    `participantJoined` / `participantLeft` events, so late joiners,
 *    reconnects (new track objects) and multi-device participants are always
 *    covered, and a mid-recording track replacement is re-attached. A rejoin
 *    that reuses the same participant ID without an intervening
 *    `participantLeft` (finding 12) fully detaches the stale object's
 *    listeners/nodes/parked element before the new one is wired up.
 *  - GR3: per-source and final-mix level metering via `getLevels()` /
 *    `getMixLevel()`; sustained-silence warnings are computed by the engine
 *    (see engine.ts), not here.
 *
 * Screen-share audio (owner decision 2026-07-10: "screen-share audio IS
 * included in whole meeting audio" — e.g. a music teacher's shared backing
 * track) is mixed the same way as mic audio, wired on RTK's `screenShareUpdate`
 * event (`self.screenShareTracks.audio` / `participant.screenShareTracks.audio`
 * — verified against the installed `@cloudflare/realtimekit` types, which is
 * the SDK's actual event/property name; there is no separate "enable/disable"
 * event beyond `screenShareUpdate` carrying `screenShareEnabled`). Remote
 * screen-share audio gets the same GR1 muted-parking treatment as remote mic
 * audio; self's screen-share audio (a local capture track, like self's mic)
 * does not need parking.
 *
 * Only mic + remote RTK tracks (including remote screen-share audio) are ever
 * routed into the mix — never page/tab playback audio (the in-meeting clip
 * player is a plain <audio> element that is never connected to this graph).
 *
 * The real browser Web Audio / DOM objects are only touched inside the
 * `default*` factory functions below, so this module (and its bookkeeping)
 * can be unit tested with plain fakes — see mixer.test.ts.
 */

const SELF_PARTICIPANT_ID = "self";
/** Suffix used to key a participant's screen-share-audio leg as a distinct mix entry. */
const SCREEN_SHARE_ID_SUFFIX = ":screen-share";

function screenShareTrackId(participantId: string): string {
  return `${participantId}${SCREEN_SHARE_ID_SUFFIX}`;
}

/** Shape of the `audioUpdate` event RTK emits on both `Self` and `Participant`. */
export interface RtkAudioUpdatePayload {
  audioEnabled: boolean;
  audioTrack: MediaStreamTrack | null | undefined;
}

/** Shape of the `screenShareUpdate` event RTK emits on both `Self` and `Participant`. */
export interface RtkScreenShareUpdatePayload {
  screenShareEnabled: boolean;
  screenShareTracks: {
    audio?: MediaStreamTrack | null;
    video?: MediaStreamTrack | null;
  };
}

/** Both `Self` and `Participant` emit these two event kinds off the same
 * object; declared as genuine overloads of one interface (rather than two
 * separate extended types) since TS can't merge same-named methods across
 * multiple `extends` targets. */
interface RtkEventTarget {
  addListener(event: "audioUpdate", callback: (payload: RtkAudioUpdatePayload) => void): unknown;
  addListener(
    event: "screenShareUpdate",
    callback: (payload: RtkScreenShareUpdatePayload) => void,
  ): unknown;
  removeListener(event: "audioUpdate", callback: (payload: RtkAudioUpdatePayload) => void): unknown;
  removeListener(
    event: "screenShareUpdate",
    callback: (payload: RtkScreenShareUpdatePayload) => void,
  ): unknown;
}

/** Duck type for RTK's `Participant` (remote audio + screen-share track owner). */
export interface RtkParticipantLike extends RtkEventTarget {
  id: string;
  name: string;
  audioTrack: MediaStreamTrack | null | undefined;
  audioEnabled?: boolean;
  screenShareEnabled?: boolean;
  screenShareTracks?: { audio?: MediaStreamTrack | null; video?: MediaStreamTrack | null };
}

/** Duck type for RTK's `Self` (the recorder's own mic + screen-share legs). */
export interface RtkSelfLike extends RtkEventTarget {
  name: string;
  audioTrack: MediaStreamTrack | null | undefined;
  audioEnabled?: boolean;
  screenShareEnabled?: boolean;
  screenShareTracks?: { audio?: MediaStreamTrack | null; video?: MediaStreamTrack | null };
}

/** Duck type for RTK's `meeting.participants.joined` (a `ParticipantMap`). */
export interface RtkParticipantMapLike {
  toArray(): RtkParticipantLike[];
  addListener(
    event: "participantJoined" | "participantLeft",
    callback: (participant: RtkParticipantLike) => void,
  ): unknown;
  removeListener(
    event: "participantJoined" | "participantLeft",
    callback: (participant: RtkParticipantLike) => void,
  ): unknown;
}

/** Minimal duck type for the RTK `meeting` object this module depends on. */
export interface RtkMeetingLike {
  self: RtkSelfLike;
  participants: { joined: RtkParticipantMapLike };
}

/** A single mixer audio node — the subset of `AudioNode` this module uses. */
export interface MixerAudioNode {
  connect(destination: MixerAudioNode): void;
  disconnect(): void;
}

/** The subset of `AnalyserNode` this module uses for level metering. */
export interface MixerAnalyserNode extends MixerAudioNode {
  fftSize: number;
  getByteTimeDomainData(array: Uint8Array): void;
}

/** The subset of `MediaStreamAudioDestinationNode` this module uses. */
export interface MixerDestinationNode extends MixerAudioNode {
  stream: MediaStream;
}

/** Injectable seam over `AudioContext` so the mixer is unit-testable without real WebAudio. */
export interface MixerAudioContext {
  readonly state: "suspended" | "running" | "closed" | "interrupted";
  /** Wraps `track` in a `MediaStream` and creates a source node for it (real impl only). */
  createTrackSource(track: MediaStreamTrack): MixerAudioNode;
  createMediaStreamDestination(): MixerDestinationNode;
  createAnalyser(): MixerAnalyserNode;
  createGain(): MixerAudioNode;
  resume(): Promise<void>;
  close(): Promise<void>;
}

/** Injectable seam over the muted `<audio>` parking element used for GR1. */
export interface ParkedAudioElement {
  /** Attaches `track` as the element's (muted) source and starts silent playback. */
  attachTrack(track: MediaStreamTrack): void;
  /** Stops playback, detaches the track and removes the element. */
  detach(): void;
}

/** Level reading for one tracked audio source (participant, self, or a screen-share leg). */
export interface MixerParticipantLevel {
  participantId: string;
  name: string;
  /** 0..1 RMS-ish level read from the source's `AnalyserNode`. */
  level: number;
  /** Last known `audioEnabled` state — used by the engine to skip warnings for muted legs. */
  enabled: boolean;
}

export interface AudioMixerOptions {
  createAudioContext?: () => MixerAudioContext;
  createParkedAudioElement?: () => ParkedAudioElement;
  analyserFftSize?: number;
}

interface TrackEntry {
  participantId: string;
  name: string;
  track: MediaStreamTrack;
  enabled: boolean;
  sourceNode: MixerAudioNode;
  analyser: MixerAnalyserNode;
  parkedEl: ParkedAudioElement | null;
}

interface ParticipantHandlers {
  participant: RtkParticipantLike;
  audioHandler: (payload: RtkAudioUpdatePayload) => void;
  screenShareHandler: (payload: RtkScreenShareUpdatePayload) => void;
}

/** Normalizes a `screenShareUpdate` payload (or a participant/self's current
 * screen-share state) into the same shape `applyTrack` expects for mic audio. */
function toScreenShareTrackPayload(
  screenShareEnabled: boolean | undefined,
  screenShareTracks: { audio?: MediaStreamTrack | null; video?: MediaStreamTrack | null } | undefined,
): { audioTrack: MediaStreamTrack | null | undefined; audioEnabled: boolean } {
  return {
    audioTrack: screenShareTracks?.audio ?? null,
    audioEnabled: screenShareEnabled ?? false,
  };
}

/** Wraps a bare `MediaStreamTrack` in a real `MediaStream` and creates a source node for it. */
function defaultCreateAudioContext(): MixerAudioContext {
  const Ctor: typeof AudioContext =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new Ctor();
  return {
    get state() {
      return ctx.state;
    },
    createTrackSource: (track) => ctx.createMediaStreamSource(new MediaStream([track])),
    createMediaStreamDestination: () => ctx.createMediaStreamDestination(),
    createAnalyser: () => ctx.createAnalyser(),
    createGain: () => ctx.createGain(),
    resume: () => ctx.resume(),
    close: () => ctx.close(),
  };
}

/** Creates a real, muted, hidden `<audio>` element used to park a remote track (GR1). */
function defaultCreateParkedAudioElement(): ParkedAudioElement {
  const el = document.createElement("audio");
  el.muted = true;
  el.autoplay = true;
  el.style.display = "none";
  document.body.appendChild(el);

  /** Attempts playback; retries once after a short delay before giving up
   * audibly (finding 8) — autoplay can be transiently blocked right after
   * `srcObject` assignment, before any user gesture has occurred. */
  const playWithRetry = () => {
    void el.play().catch(() => {
      setTimeout(() => {
        void el.play().catch(() => {
          console.warn(
            "[audio-recorder] parked <audio> element failed to play twice; this remote track's audio may be silently missing from the recording (Chrome bug w3c/webrtc-pc#2564).",
          );
        });
      }, 300);
    });
  };

  return {
    attachTrack(track) {
      el.srcObject = new MediaStream([track]);
      playWithRetry();
    },
    detach() {
      el.pause();
      el.srcObject = null;
      el.remove();
    },
  };
}

/** Reads an approximate 0..1 RMS level from an analyser's time-domain buffer. */
function readLevel(analyser: MixerAnalyserNode): number {
  const buffer = new Uint8Array(analyser.fftSize);
  analyser.getByteTimeDomainData(buffer);
  let sumSquares = 0;
  for (let i = 0; i < buffer.length; i++) {
    const normalized = (buffer[i] - 128) / 128;
    sumSquares += normalized * normalized;
  }
  return Math.sqrt(sumSquares / buffer.length);
}

/**
 * Builds and maintains the WebAudio mix graph for one recording session.
 * One instance is created per `start()`/`stop()` cycle of the engine.
 */
export class AudioMixer {
  private readonly meeting: RtkMeetingLike;
  private readonly createAudioContext: () => MixerAudioContext;
  private readonly createParkedAudioElement: () => ParkedAudioElement;
  private readonly analyserFftSize: number;

  private ctx: MixerAudioContext | null = null;
  private mixBus: MixerAudioNode | null = null;
  private dest: MixerDestinationNode | null = null;
  private mixAnalyser: MixerAnalyserNode | null = null;
  private started = false;

  private readonly tracks = new Map<string, TrackEntry>();
  private readonly participantHandlers = new Map<string, ParticipantHandlers>();

  private readonly onSelfAudioUpdate = (payload: RtkAudioUpdatePayload) => {
    this.applyTrack(SELF_PARTICIPANT_ID, this.meeting.self.name || "You", payload, false);
  };
  private readonly onSelfScreenShareUpdate = (payload: RtkScreenShareUpdatePayload) => {
    this.applyTrack(
      screenShareTrackId(SELF_PARTICIPANT_ID),
      `${this.meeting.self.name || "You"} — screen share`,
      toScreenShareTrackPayload(payload.screenShareEnabled, payload.screenShareTracks),
      false,
    );
  };
  private readonly onParticipantJoined = (participant: RtkParticipantLike) => {
    this.attachParticipant(participant);
  };
  private readonly onParticipantLeft = (participant: RtkParticipantLike) => {
    this.detachParticipant(participant);
  };
  private readonly onVisibilityChange = () => {
    this.tryResume();
  };
  private readonly onUserGesture = () => {
    this.tryResume();
  };

  constructor(meeting: RtkMeetingLike, options: AudioMixerOptions = {}) {
    this.meeting = meeting;
    this.createAudioContext = options.createAudioContext ?? defaultCreateAudioContext;
    this.createParkedAudioElement =
      options.createParkedAudioElement ?? defaultCreateParkedAudioElement;
    this.analyserFftSize = options.analyserFftSize ?? 1024;
  }

  /** Builds the mix graph, attaches self + all currently-joined participants, and returns the mixed stream. */
  start(): MediaStream {
    if (this.started) {
      throw new Error("AudioMixer already started");
    }
    this.started = true;

    const ctx = this.createAudioContext();
    this.ctx = ctx;
    this.mixBus = ctx.createGain();
    this.dest = ctx.createMediaStreamDestination();
    this.mixAnalyser = ctx.createAnalyser();
    this.mixAnalyser.fftSize = this.analyserFftSize;
    this.mixBus.connect(this.dest);
    this.mixBus.connect(this.mixAnalyser);

    // Finding 8: don't wait for a future gesture/visibility change to attempt
    // the first resume — try it immediately. `ensureResumed()` (awaited by the
    // engine right after `start()`) is the authoritative check before
    // MediaRecorder is allowed to start; this is just the earliest possible
    // best-effort attempt.
    void ctx.resume().catch(() => {});

    const self = this.meeting.self;
    self.addListener("audioUpdate", this.onSelfAudioUpdate);
    self.addListener("screenShareUpdate", this.onSelfScreenShareUpdate);
    this.applyTrack(
      SELF_PARTICIPANT_ID,
      self.name || "You",
      { audioTrack: self.audioTrack, audioEnabled: self.audioEnabled ?? true },
      false,
    );
    this.applyTrack(
      screenShareTrackId(SELF_PARTICIPANT_ID),
      `${self.name || "You"} — screen share`,
      toScreenShareTrackPayload(self.screenShareEnabled, self.screenShareTracks),
      false,
    );

    for (const participant of this.meeting.participants.joined.toArray()) {
      this.attachParticipant(participant);
    }
    this.meeting.participants.joined.addListener("participantJoined", this.onParticipantJoined);
    this.meeting.participants.joined.addListener("participantLeft", this.onParticipantLeft);

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.onVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("pointerdown", this.onUserGesture, { once: true });
      window.addEventListener("keydown", this.onUserGesture, { once: true });
    }

    return this.dest.stream;
  }

  /**
   * Attempts to resume a suspended `AudioContext` right now and reports the
   * resulting state (finding 8). The engine awaits this immediately after
   * `start()`: a context still `suspended` at that point means MediaRecorder
   * would record silence, so the engine treats that as a hard start failure
   * instead of silently proceeding.
   */
  async ensureResumed(): Promise<"suspended" | "running" | "closed" | "interrupted" | "unknown"> {
    if (!this.ctx) return "unknown";
    if (this.ctx.state === "suspended") {
      try {
        await this.ctx.resume();
      } catch {
        // Swallowed — `contextState` below reflects whatever actually happened.
      }
    }
    return this.contextState;
  }

  private attachParticipant(participant: RtkParticipantLike): void {
    const existing = this.participantHandlers.get(participant.id);
    if (existing && existing.participant !== participant) {
      // Finding 12: a rejoin can reuse the same participant ID without RTK
      // ever emitting `participantLeft` for the old object. Fully detach it
      // (listeners + its mixed tracks/parked elements) before wiring up the
      // new one — otherwise the stale object's listener survives to page
      // teardown and can rewire the mixer back onto a now-detached track.
      this.detachParticipant(existing.participant);
    }

    const audioHandler = (payload: RtkAudioUpdatePayload) => {
      this.applyTrack(participant.id, participant.name, payload, true);
    };
    const screenShareHandler = (payload: RtkScreenShareUpdatePayload) => {
      this.applyTrack(
        screenShareTrackId(participant.id),
        `${participant.name} — screen share`,
        toScreenShareTrackPayload(payload.screenShareEnabled, payload.screenShareTracks),
        true,
      );
    };
    participant.addListener("audioUpdate", audioHandler);
    participant.addListener("screenShareUpdate", screenShareHandler);
    this.participantHandlers.set(participant.id, { participant, audioHandler, screenShareHandler });

    this.applyTrack(
      participant.id,
      participant.name,
      { audioTrack: participant.audioTrack, audioEnabled: participant.audioEnabled ?? true },
      true,
    );
    this.applyTrack(
      screenShareTrackId(participant.id),
      `${participant.name} — screen share`,
      toScreenShareTrackPayload(participant.screenShareEnabled, participant.screenShareTracks),
      true,
    );
  }

  private detachParticipant(participant: RtkParticipantLike): void {
    const entry = this.participantHandlers.get(participant.id);
    if (entry) {
      entry.participant.removeListener("audioUpdate", entry.audioHandler);
      entry.participant.removeListener("screenShareUpdate", entry.screenShareHandler);
      this.participantHandlers.delete(participant.id);
    }
    this.removeTrackEntry(participant.id);
    this.removeTrackEntry(screenShareTrackId(participant.id));
  }

  /** Adds, replaces, or drops the wiring for one participant's track (GR2 rewiring). */
  private applyTrack(
    participantId: string,
    name: string,
    payload: { audioTrack: MediaStreamTrack | null | undefined; audioEnabled: boolean },
    isRemote: boolean,
  ): void {
    const track = payload.audioTrack ?? null;
    const existing = this.tracks.get(participantId);

    if (existing && existing.track === track) {
      // Same track object (e.g. a mute/unmute that only flips `enabled`) — WebAudio already
      // reflects `track.enabled` automatically, so just keep our bookkeeping current.
      existing.enabled = payload.audioEnabled;
      existing.name = name;
      return;
    }

    if (existing) {
      this.teardownEntry(existing);
      this.tracks.delete(participantId);
    }

    if (!track || !this.ctx || !this.mixBus) {
      return;
    }

    const sourceNode = this.ctx.createTrackSource(track);
    const analyser = this.ctx.createAnalyser();
    analyser.fftSize = this.analyserFftSize;
    sourceNode.connect(analyser);
    sourceNode.connect(this.mixBus);

    let parkedEl: ParkedAudioElement | null = null;
    if (isRemote) {
      parkedEl = this.createParkedAudioElement();
      parkedEl.attachTrack(track);
    }

    this.tracks.set(participantId, {
      participantId,
      name,
      track,
      enabled: payload.audioEnabled,
      sourceNode,
      analyser,
      parkedEl,
    });
  }

  private removeTrackEntry(participantId: string): void {
    const entry = this.tracks.get(participantId);
    if (!entry) return;
    this.teardownEntry(entry);
    this.tracks.delete(participantId);
  }

  private teardownEntry(entry: TrackEntry): void {
    entry.sourceNode.disconnect();
    entry.analyser.disconnect();
    entry.parkedEl?.detach();
  }

  /** Current per-source levels (self + every remote participant currently in the mix,
   * including any active screen-share-audio legs). */
  getLevels(): MixerParticipantLevel[] {
    const levels: MixerParticipantLevel[] = [];
    for (const entry of this.tracks.values()) {
      levels.push({
        participantId: entry.participantId,
        name: entry.name,
        level: readLevel(entry.analyser),
        enabled: entry.enabled,
      });
    }
    return levels;
  }

  /** Current level of the final mixed-down stream. */
  getMixLevel(): number {
    return this.mixAnalyser ? readLevel(this.mixAnalyser) : 0;
  }

  /** The underlying `AudioContext.state`, or "unknown" before `start()`/after `stop()`. */
  get contextState(): "suspended" | "running" | "closed" | "interrupted" | "unknown" {
    return this.ctx?.state ?? "unknown";
  }

  private tryResume(): void {
    if (this.ctx && this.ctx.state === "suspended") {
      void this.ctx.resume().catch(() => {
        // Surfaced as a warning by the engine's periodic contextState check instead.
      });
    }
  }

  /** Tears down every node/listener/parked element and closes the AudioContext. */
  stop(): void {
    if (!this.started) return;
    this.started = false;

    this.meeting.self.removeListener("audioUpdate", this.onSelfAudioUpdate);
    this.meeting.self.removeListener("screenShareUpdate", this.onSelfScreenShareUpdate);
    this.meeting.participants.joined.removeListener("participantJoined", this.onParticipantJoined);
    this.meeting.participants.joined.removeListener("participantLeft", this.onParticipantLeft);
    for (const { participant, audioHandler, screenShareHandler } of this.participantHandlers.values()) {
      participant.removeListener("audioUpdate", audioHandler);
      participant.removeListener("screenShareUpdate", screenShareHandler);
    }
    this.participantHandlers.clear();

    for (const entry of this.tracks.values()) {
      this.teardownEntry(entry);
    }
    this.tracks.clear();

    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.onVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("pointerdown", this.onUserGesture);
      window.removeEventListener("keydown", this.onUserGesture);
    }

    const ctx = this.ctx;
    this.ctx = null;
    this.mixBus = null;
    this.dest = null;
    this.mixAnalyser = null;
    void ctx?.close().catch(() => {});
  }
}
