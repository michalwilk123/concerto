"use client";

/**
 * hooks/useAudioRecorder.ts
 *
 * Thin React wrapper around `RecordingEngine` (lib/audio-recorder/engine.ts) —
 * the pinned interface the meeting UI is built against. Owns no rendering;
 * just bridges the engine's callback-based events into React state.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useIsMobile } from "@/hooks/useIsMobile";
import { recordingDiagnostic, recordingErrorDetails } from "@/lib/audio-recorder/diagnostics";
import {
  type AudioRecorderWarning,
  isRecorderEnvironmentSupported,
  RecordingEngine,
  stopActiveRecording,
} from "@/lib/audio-recorder/engine";
import type { RtkMeetingLike } from "@/lib/audio-recorder/mixer";

export type { AudioRecorderWarning };

/** The recorder's state as seen by the UI (the engine's internal "stopped" collapses to "idle"). */
export type AudioRecorderState = "idle" | "starting" | "recording" | "stopping" | "failed";

export interface UseAudioRecorderResult {
  state: AudioRecorderState;
  elapsedSec: number;
  /** Current, self-clearing warnings (e.g. "participant X is silent"). */
  warnings: AudioRecorderWarning[];
  /** Terminal/last failure message, if any. */
  error: string | null;
  /** Resolves once recording has actually started. */
  start(): Promise<void>;
  stop(): Promise<void>;
  /**
   * Finding 7: local-only teardown for a server-initiated stop (another
   * admin/teacher, the 2h backstop, or meeting teardown) — never re-calls
   * the stop route and suppresses the uploader's now-expected
   * irrecoverable-error surfacing. Use this instead of `stop()` when
   * reacting to a `recording_status` "stopped"/"finalized" event or a
   * status-reconcile GET that found no active recording, rather than a
   * local user action.
   */
  stopLocalOnly(): void;
  /**
   * Finding 4 (audio_epic_open_bugs.md) / Ticket 14 "any teacher/admin may
   * stop": stops a recording THIS hook's engine did not start locally — a
   * DIFFERENT teacher/admin's browser is the actual local recorder for the
   * meeting's currently active recording, and this client (any teacher/
   * admin) clicked Stop anyway. Calls the stop route directly with the
   * given `audioId`; there is no local engine session to drive here. Throws
   * on a non-2xx response so the caller can surface an error toast; the
   * actual recorder's browser tears down its local capture via the
   * resulting `recording_status` "stopped" broadcast, same as any other
   * server-initiated stop (see `stopLocalOnly` above).
   */
  stopOther(audioId: string): Promise<void>;
  /** MediaRecorder + opus + desktop capability check. */
  isSupported: boolean;
}

/** Headless client-side audio recorder for one meeting: mixer + MediaRecorder + tus upload. */
export function useAudioRecorder(opts: {
  meeting: unknown;
  meetingId: string;
}): UseAudioRecorderResult {
  const isMobile = useIsMobile();
  const [state, setState] = useState<AudioRecorderState>("idle");
  const [elapsedSec, setElapsedSec] = useState(0);
  const [warnings, setWarnings] = useState<AudioRecorderWarning[]>([]);
  const [error, setError] = useState<string | null>(null);
  const engineRef = useRef<RecordingEngine | null>(null);

  const isSupported = !isMobile && isRecorderEnvironmentSupported();
  const mountDiagnostic = useRef({
    meetingId: opts.meetingId,
    meeting: opts.meeting,
    isMobile,
    isSupported,
  });

  useEffect(() => {
    const diagnostic = mountDiagnostic.current;
    recordingDiagnostic("hook.mounted", diagnostic);
    return () => {
      recordingDiagnostic("hook.unmounted", { meetingId: diagnostic.meetingId });
      engineRef.current?.dispose();
    };
  }, []);

  const start = useCallback(async () => {
    recordingDiagnostic("hook.start.invoked", {
      meetingId: opts.meetingId,
      meeting: opts.meeting,
      isMobile,
      isSupported,
    });
    if (!isSupported) {
      recordingDiagnostic("hook.start.unsupported", { meetingId: opts.meetingId, isMobile });
      setError("Recording is not supported in this browser.");
      return;
    }
    setError(null);
    setElapsedSec(0);
    setWarnings([]);
    const engine = new RecordingEngine({
      meeting: opts.meeting as RtkMeetingLike,
      meetingId: opts.meetingId,
      onEvent: (event) => {
        recordingDiagnostic("hook.engine.event", { meetingId: opts.meetingId, engineEvent: event });
        switch (event.kind) {
          case "state":
            setState(event.state === "stopped" ? "idle" : event.state);
            break;
          case "elapsed":
            setElapsedSec(event.elapsedSec);
            break;
          case "warnings":
            setWarnings(event.warnings);
            break;
          case "error":
            setError(event.message);
            break;
          default:
            break;
        }
      },
    });
    engineRef.current = engine;
    try {
      await engine.start();
      recordingDiagnostic("hook.start.finished", { meetingId: opts.meetingId });
    } catch (error) {
      recordingDiagnostic("hook.start.threw", {
        meetingId: opts.meetingId,
        ...recordingErrorDetails(error),
      });
      throw error;
    }
  }, [isMobile, isSupported, opts.meeting, opts.meetingId]);

  const stop = useCallback(async () => {
    recordingDiagnostic("hook.stop.invoked", {
      meetingId: opts.meetingId,
      hasEngine: engineRef.current !== null,
    });
    await engineRef.current?.stop();
    recordingDiagnostic("hook.stop.finished", { meetingId: opts.meetingId });
  }, [opts.meetingId]);

  const stopLocalOnly = useCallback(() => {
    recordingDiagnostic("hook.stop_local_only.invoked", {
      meetingId: opts.meetingId,
      hasEngine: engineRef.current !== null,
    });
    engineRef.current?.stopRemotely();
  }, [opts.meetingId]);

  const stopOther = useCallback(
    async (audioId: string) => {
      recordingDiagnostic("hook.stop_other.invoked", { meetingId: opts.meetingId, audioId });
      await stopActiveRecording(opts.meetingId, audioId);
      recordingDiagnostic("hook.stop_other.finished", { meetingId: opts.meetingId, audioId });
    },
    [opts.meetingId],
  );

  return { state, elapsedSec, warnings, error, start, stop, stopLocalOnly, stopOther, isSupported };
}
