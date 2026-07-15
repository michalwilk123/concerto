"use client";

/**
 * components/audio/MeetingAudioRecording.tsx
 *
 * In-meeting audio recording UI (Ticket 14, Phase 3b). One file, one shared
 * context, three small consumers — deliberately kept to a single component
 * file per the "fewer, richer components" directive:
 *
 *  - `MeetingAudioProvider` — owns the recorder engine (useAudioRecorder),
 *    the guest websocket token handoff, the initial status/clip-list fetch,
 *    the `recording_status` socket subscription, and all toast/warning
 *    logic. Mounted once per meeting (in VideoRoom).
 *  - `MeetingAudioRecordControl` — the start/stop button + elapsed time.
 *    Teacher/admin, desktop, supported-browser only.
 *  - `MeetingAudioIndicator` — the "Recording · started by X" chip, visible
 *    to everyone (guests, students, mobile) whenever a recording is active.
 *  - `MeetingAudioClipsPanel` — this meeting's clip list + inline playback.
 *    Rendered in the sidebar/mobile "Audio" tab, available to everyone.
 *
 * All three consumers read `useMeetingAudioRecording()` — no prop drilling
 * through Sidebar.tsx/MobileTabBar.tsx is needed since they're all rendered
 * inside the provider's subtree in VideoRoom.tsx.
 */

import { AlertCircle, Loader2, Mic, Play } from "lucide-react";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useChatSocket } from "@/components/chat/ChatSocketProvider";
import { useToast } from "@/components/Toast";
import { Badge } from "@/components/ui/badge";
import { ButtonGroup } from "@/components/ui/button-group";
import { EmptyState } from "@/components/ui/empty-state";
import { EntityListRow } from "@/components/ui/entity-list-row";
import { IconButton } from "@/components/ui/icon-button";
import { LoadingIndicator } from "@/components/ui/loading-state";
import { type AudioRecorderState, useAudioRecorder } from "@/hooks/useAudioRecorder";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useTranslation } from "@/hooks/useTranslation";
import {
  type MeetingAudioClip,
  type RoomRecordingActiveStatus,
  RoomRecordingApiError,
  roomRecordingApi,
} from "@/lib/api-client";
import { useSession } from "@/lib/auth-client";

// ─── Shared context ──────────────────────────────────────────────────────────

interface MeetingAudioContextValue {
  meetingId: string;
  /** Header value for the three recording GETs; attached whenever a signed
   * participant token is available, regardless of session state — see the
   * `apiToken` computation below for why this is safe alongside a session. */
  apiToken?: string | null;
  active: RoomRecordingActiveStatus | null;
  clips: MeetingAudioClip[];
  clipsLoading: boolean;
  clipsError: string | null;
  refetchClips: () => void;
  recorderState: AudioRecorderState;
  elapsedSec: number;
  isSupported: boolean;
  start: () => Promise<void>;
  stop: () => Promise<void>;
  /** Finding 4: stop a specific server-active recording THIS client did not
   * start locally (a different teacher/admin is the local recorder) — see
   * `MeetingAudioRecordControl` below. */
  stopOther: (audioId: string) => Promise<void>;
}

const MeetingAudioContext = createContext<MeetingAudioContextValue | null>(null);

function useMeetingAudioRecording(): MeetingAudioContextValue {
  const ctx = useContext(MeetingAudioContext);
  if (!ctx) {
    throw new Error("useMeetingAudioRecording must be used within MeetingAudioProvider");
  }
  return ctx;
}

// ─── recording_status wire payload (see ticket13_14_audio_recorder_plan.md) ─

interface RecordingStatusMessage {
  type?: string;
  meetingId?: string;
  state?: "started" | "stopped" | "finalized";
  audioId?: string;
  startedByName?: string | null;
  partial?: boolean;
  failureReason?: string | null;
  status?: "ready" | "failed";
}

// How long after a local start()/stop() click we treat an incoming broadcast
// of that same transition as "mine" — skips the redundant toast (the button
// already gave the actor instant feedback).
const LOCAL_ACTION_DEDUPE_MS = 5000;
// At most one toast per warning kind per this window.
const WARNING_TOAST_THROTTLE_MS = 60_000;
// Finding 11 safety-net resync interval — a dropped `stopped`/`finalized`
// notify would otherwise leave the indicator or a clip's "processing…"
// spinner stuck until the socket happens to reconnect. Modest and
// self-limiting (see the reconcile effect below): not the primary path (the
// recording_status websocket notify is), only a backstop.
const RECONCILE_POLL_MS = 20_000;

export function MeetingAudioProvider({
  meetingId,
  meeting,
  participantToken,
  children,
}: {
  meetingId: string;
  meeting: unknown;
  participantToken?: string | null;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const { data: session } = useSession();
  const isGuest = !session?.user;
  // Attach the header whenever we have a token, regardless of session state —
  // not just for guests. Mobile-app users load this page in a WebView where
  // the session cookie may be absent even though they're a signed-in user
  // (auth flows through a token/hash param instead), so gating on `isGuest`
  // alone silently drops the header exactly when it's needed. This is safe
  // alongside a real session too: authorizeMeetingRead (lib/meeting-read-auth.ts)
  // checks for a session FIRST and returns on that branch without ever reading
  // this header, so sending it on a sessioned request is a no-op there.
  const apiToken = participantToken ?? undefined;
  const { status: socketStatus, addMessageListener, setGuestToken } = useChatSocket();

  const recorder = useAudioRecorder({ meeting, meetingId });
  const recorderState = recorder.state;
  const startRecorder = recorder.start;
  const stopRecorder = recorder.stop;
  const stopOtherRecorder = recorder.stopOther;
  // Finding 7: local-only teardown for a server-initiated stop (another
  // admin/teacher, the 2h backstop, meeting teardown, or a reconcile GET
  // that found no active recording) — see useAudioRecorder's doc comment.
  const stopRecorderLocalOnly = recorder.stopLocalOnly;

  const [active, setActive] = useState<RoomRecordingActiveStatus | null>(null);
  const [clips, setClips] = useState<MeetingAudioClip[]>([]);
  const [clipsLoading, setClipsLoading] = useState(true);
  const [clipsError, setClipsError] = useState<string | null>(null);

  const localActionRef = useRef<{ type: "start" | "stop"; at: number } | null>(null);
  const lastWarningToastAtRef = useRef<Record<string, number>>({});
  const lastErrorToastedRef = useRef<string | null>(null);

  // Guests authenticate the chat socket's upgrade via the signed participant
  // token (there's no cookie); session users are unaffected (byte-for-byte
  // unchanged — ChatSocketProvider never sends a token for them).
  useEffect(() => {
    if (isGuest && participantToken) {
      setGuestToken(participantToken);
    }
    return () => setGuestToken(null);
  }, [isGuest, participantToken, setGuestToken]);

  const fetchStatus = useCallback(async () => {
    try {
      const result = await roomRecordingApi.status(meetingId, apiToken);
      setActive(result.active);
      if (
        !result.active &&
        // Finding 10: also reconcile out of "stopping" — our own local
        // stop() may still be mid-drain while the server has already ended
        // the recording (another admin/teacher's stop reached the server
        // first). Without this, a dropped `stopped` notify combined with a
        // still-running local drain would otherwise only self-correct once
        // that drain's own (up to 2-minute) deadline elapses.
        (recorderState === "recording" ||
          recorderState === "starting" ||
          recorderState === "stopping")
      ) {
        // The server has no active recording for us anymore — another
        // admin/teacher stopped it, the 2h backstop fired, or we simply
        // never heard the `stopped` notify. Tear down locally only: the
        // stop route has already run server-side (finding 7).
        stopRecorderLocalOnly();
      }
    } catch {
      // Non-fatal: the socket still delivers live start/stop events; a failed
      // one-shot status fetch shouldn't block the rest of the meeting UI.
    }
  }, [meetingId, apiToken, recorderState, stopRecorderLocalOnly]);

  const fetchClips = useCallback(async () => {
    setClipsError(null);
    try {
      const result = await roomRecordingApi.list(meetingId, apiToken);
      setClips(result.recordings);
    } catch (err) {
      setClipsError(err instanceof Error ? err.message : t("audio.loadFailed"));
    } finally {
      setClipsLoading(false);
    }
  }, [meetingId, apiToken, t]);

  // Initial state on mount, and again whenever the socket goes from
  // not-open to open (covers both first join and a reconnect) — a socket
  // only delivers deltas, so a mid-recording joiner needs this one-shot GET.
  const wasOpenRef = useRef(false);
  useEffect(() => {
    const isOpen = socketStatus === "open";
    if (isOpen && !wasOpenRef.current) {
      fetchStatus();
      fetchClips();
    }
    wasOpenRef.current = isOpen;
  }, [socketStatus, fetchStatus, fetchClips]);

  // Finding 11: NOTIFY (pg_notify -> websocket) is intentionally best-effort
  // — a dropped `stopped`/`finalized` event previously only got repaired on
  // the socket's next open transition, so a connection that stays open but
  // loses one notification could leave the indicator, or a clip's
  // "processing…" spinner, stuck indefinitely. This is a safety-net resync,
  // not the primary path (the notify is): it's self-limiting, skipping the
  // network entirely once nothing is pending (no active recording and no
  // clip still `processing`), via refs so the interval itself doesn't need
  // to be torn down and recreated on every state change.
  const activeRef = useRef(active);
  activeRef.current = active;
  const clipsRef = useRef(clips);
  clipsRef.current = clips;
  useEffect(() => {
    if (socketStatus !== "open") return;
    const timer = setInterval(() => {
      const hasPendingClip = clipsRef.current.some((clip) => clip.status === "processing");
      if (!activeRef.current && !hasPendingClip) return;
      fetchStatus();
      fetchClips();
    }, RECONCILE_POLL_MS);
    return () => clearInterval(timer);
  }, [socketStatus, fetchStatus, fetchClips]);

  // Live recording_status updates.
  useEffect(() => {
    const remove = addMessageListener((data) => {
      const msg = data as RecordingStatusMessage;
      if (msg.type !== "recording_status" || msg.meetingId !== meetingId) return;

      const local = localActionRef.current;
      const isMine =
        !!local &&
        local.type === (msg.state === "started" ? "start" : "stop") &&
        Date.now() - local.at < LOCAL_ACTION_DEDUPE_MS;
      if (isMine) localActionRef.current = null;

      if (msg.state === "started") {
        setActive({
          audioId: msg.audioId ?? "",
          startedByName: msg.startedByName ?? null,
          startedAt: new Date().toISOString(),
        });
        if (!isMine) {
          toast.success(t("audio.meeting.startedToast", { name: msg.startedByName ?? "—" }));
        }
        fetchClips();
      } else if (msg.state === "stopped") {
        setActive(null);
        // A server-side stop (another teacher, meeting teardown, watchdog, or
        // the 2h backstop) must also stop capture on the originating laptop.
        // Finding 7: use the local-only teardown, not the normal stop() — the
        // server row is already gone, so re-POSTing /stop is pointless, and
        // the uploader's in-flight PATCH can now legitimately 410; a normal
        // stop() would race that and could surface a misleading "upload
        // failed" toast for what is actually a clean, already-successful
        // remote stop.
        //
        // Finding 10: also tear down from "stopping" — a remote stop (e.g.
        // a second teacher/admin's Stop click reaching the server first)
        // can arrive while OUR OWN local stop() is still mid-drain.
        // `stopRemotely()`/`stopLocalOnly()` is now effective in that state
        // too (see engine.ts), so this no longer leaves the drain running
        // for up to its full deadline against a server that already ended
        // the recording.
        if (
          recorderState === "recording" ||
          recorderState === "starting" ||
          recorderState === "stopping"
        ) {
          stopRecorderLocalOnly();
        }
        if (!isMine) {
          toast[msg.partial ? "warning" : "info"](
            msg.partial ? t("audio.meeting.partialStoppedToast") : t("audio.meeting.stoppedToast"),
          );
        }
        fetchClips();
      } else if (msg.state === "finalized") {
        // The clip finished processing (ready or failed) — refetch so its row
        // stops showing "processing…". No toast: "stopped" already told the
        // user a clip was on its way.
        setActive((current) => (current?.audioId === msg.audioId ? null : current));
        fetchClips();
      }
    });
    return remove;
  }, [meetingId, addMessageListener, fetchClips, recorderState, stopRecorderLocalOnly, toast, t]);

  // Throttled warning toasts (at most one per kind per minute).
  useEffect(() => {
    if (recorder.warnings.length === 0) return;
    const now = Date.now();
    for (const warning of recorder.warnings) {
      const last = lastWarningToastAtRef.current[warning.kind] ?? 0;
      if (now - last < WARNING_TOAST_THROTTLE_MS) continue;
      lastWarningToastAtRef.current[warning.kind] = now;

      if (warning.kind === "participant-silent") {
        toast.warning(
          warning.participantName
            ? t("audio.meeting.warningParticipantSilent", { name: warning.participantName })
            : t("audio.meeting.warningParticipantSilentUnknown"),
        );
      } else if (warning.kind === "mix-silent") {
        toast.warning(t("audio.meeting.warningMixSilent"));
      } else if (warning.kind === "context-suspended") {
        toast.warning(t("audio.meeting.warningContextSuspended"));
      }
    }
  }, [recorder.warnings, toast, t]);

  // Error toast (once per new error message).
  useEffect(() => {
    if (recorder.error && recorder.error !== lastErrorToastedRef.current) {
      lastErrorToastedRef.current = recorder.error;
      toast.error(recorder.error);
    } else if (!recorder.error) {
      lastErrorToastedRef.current = null;
    }
  }, [recorder.error, toast]);

  const start = useCallback(async () => {
    localActionRef.current = { type: "start", at: Date.now() };
    await startRecorder();
  }, [startRecorder]);

  const stop = useCallback(async () => {
    localActionRef.current = { type: "stop", at: Date.now() };
    await stopRecorder();
  }, [stopRecorder]);

  // Finding 4: stop a recording THIS client did not start locally (a
  // different teacher/admin is the local recorder) — see
  // `MeetingAudioRecordControl`. Same dedupe treatment as the normal `stop`
  // above (the actor already gets instant button feedback, so the resulting
  // `recording_status` "stopped" broadcast shouldn't also toast them), but
  // on failure the dedupe is rolled back so a later, real "stopped" toast
  // for someone else's action isn't accidentally swallowed.
  const stopOther = useCallback(
    async (audioId: string) => {
      localActionRef.current = { type: "stop", at: Date.now() };
      try {
        await stopOtherRecorder(audioId);
      } catch (err) {
        localActionRef.current = null;
        toast.error(err instanceof Error ? err.message : "Failed to stop recording.");
      }
    },
    [stopOtherRecorder, toast],
  );

  const value: MeetingAudioContextValue = {
    meetingId,
    apiToken,
    active,
    clips,
    clipsLoading,
    clipsError,
    refetchClips: fetchClips,
    recorderState: recorder.state,
    elapsedSec: recorder.elapsedSec,
    isSupported: recorder.isSupported,
    start,
    stop,
    stopOther,
  };

  return <MeetingAudioContext.Provider value={value}>{children}</MeetingAudioContext.Provider>;
}

// ─── Record control (control-bar toolbar item) ───────────────────────────────

function formatElapsed(totalSec: number): string {
  const total = Math.max(0, Math.floor(totalSec));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${m}:${ss}`;
}

/** Visible only to teachers/admins, on desktop, in a supported browser. */
export function MeetingAudioRecordControl({ visible }: { visible: boolean }) {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const { recorderState, elapsedSec, isSupported, active, start, stop, stopOther } =
    useMeetingAudioRecording();

  if (!visible || isMobile || !isSupported) return null;

  const isBusy = recorderState === "starting" || recorderState === "stopping";
  const isLocalRecording = recorderState === "recording";
  // Finding 4 (audio_epic_open_bugs.md) / Ticket 14 acceptance "any
  // teacher/admin may stop": deriving Start-vs-Stop from the LOCAL engine
  // state alone breaks for a SECOND teacher/admin who didn't start the
  // recording — their own engine is idle, so the old logic offered "Start"
  // and got a 409 back. The button must also consider the SERVER's active
  // state (`active`, already tracked by the provider from the status fetch
  // + `recording_status` broadcast): whenever there's a server-active
  // recording this client is not the local recorder for, show Stop and
  // route the click through `stopOther(active.audioId)` — which stops that
  // exact recording server-side; the actual recorder's browser then tears
  // itself down locally via the resulting `recording_status` "stopped"
  // event (finding 10's path). When this client IS the local recorder,
  // behavior is unchanged (its own `stop()`).
  const isRemoteActive = !isLocalRecording && !isBusy && active !== null;
  const isRecording = isLocalRecording || isRemoteActive;
  const isIdle = !isBusy && !isRecording;

  const label = isLocalRecording
    ? formatElapsed(elapsedSec)
    : isRemoteActive
      ? active?.startedByName
        ? t("audio.meeting.indicatorStartedBy", { name: active.startedByName })
        : t("audio.meeting.indicatorUnknown")
      : recorderState === "starting"
        ? t("audio.meeting.starting")
        : recorderState === "stopping"
          ? t("audio.meeting.stopping")
          : t("audio.meeting.record");

  const dot = (
    <span
      className={
        isRecording || isBusy
          ? "inline-block h-2.5 w-2.5 shrink-0 animate-pulse rounded-full bg-[var(--accent-red)]"
          : "inline-block h-2.5 w-2.5 shrink-0 rounded-full bg-current"
      }
    />
  );

  return (
    <ButtonGroup
      variant="toolbar"
      items={[
        {
          id: "audio-record",
          label,
          ariaLabel: isRecording ? t("audio.meeting.stopTitle") : t("audio.meeting.recordTitle"),
          icon: isRecording || isBusy ? dot : <Mic size={16} />,
          tone: isRecording ? "danger" : "neutral",
          loading: isBusy,
          onClick: () => {
            if (isIdle) void start();
            else if (isLocalRecording) void stop();
            else if (isRemoteActive && active) void stopOther(active.audioId);
          },
        },
      ]}
    />
  );
}

// ─── Always-visible recording indicator ──────────────────────────────────────

/** Visible to every participant (guests, students, mobile included) whenever
 * a recording is active. Distinct in placement and styling from RTK's own
 * `RtkRecordingIndicator` (video recording, top-right of the video grid). */
export function MeetingAudioIndicator() {
  const { t } = useTranslation();
  const { active } = useMeetingAudioRecording();

  if (!active) return null;

  const label = active.startedByName
    ? t("audio.meeting.indicatorStartedBy", { name: active.startedByName })
    : t("audio.meeting.indicatorUnknown");

  return (
    <div
      style={{
        display: "flex",
        justifyContent: "center",
        padding: "6px 0",
        background: "var(--bg-secondary)",
        borderBottom: "1px solid var(--border-subtle)",
      }}
    >
      <span
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 7,
          padding: "3px 12px",
          borderRadius: 999,
          background: "rgba(229, 57, 53, 0.12)",
          border: "1px solid rgba(229, 57, 53, 0.35)",
          color: "var(--accent-red)",
          fontSize: "0.78rem",
          fontWeight: 600,
        }}
      >
        <span className="inline-block h-2 w-2 shrink-0 animate-pulse rounded-full bg-[var(--accent-red)]" />
        {label}
      </span>
    </div>
  );
}

// ─── This meeting's clips list ───────────────────────────────────────────────

const STATUS_COLORS: Record<string, string> = {
  recording: "var(--accent-red)",
  processing: "var(--accent-orange)",
  failed: "var(--accent-red)",
};

function formatSize(bytes: number | null): string {
  if (bytes == null) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function formatDate(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatDuration(seconds: number | null): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return "—";
  return formatElapsed(seconds);
}

// Recordings are WebM/Opus by deliberate decision (ticket13_14_audio_recorder_plan.md)
// — Safari/WKWebView (iOS, incl. the mobile app's in-meeting WebView) can't
// decode that container. Detected once via canPlayType and cached at module
// scope (it never changes mid-session). `useSyncExternalStore` mirrors
// hooks/useIsMobile.ts's pattern for reading a client-only value without a
// hydration-mismatch flash: the server snapshot (assume playable) matches
// what SSR renders, then React resyncs to the real client value before
// paint — no visible flash of a play button on iOS.
let cachedWebmOpusPlayable: boolean | null = null;
function computeWebmOpusPlayable(): boolean {
  if (cachedWebmOpusPlayable !== null) return cachedWebmOpusPlayable;
  const support = document.createElement("audio").canPlayType('audio/webm; codecs="opus"');
  cachedWebmOpusPlayable = support === "probably" || support === "maybe";
  return cachedWebmOpusPlayable;
}
function getServerSnapshot() {
  return true;
}
function noopSubscribe() {
  return () => {};
}
function useWebmOpusPlayable(): boolean {
  return useSyncExternalStore(noopSubscribe, computeWebmOpusPlayable, getServerSnapshot);
}

/** This meeting's clips, newest first, incl. a live "recording…" row.
 * Available to everyone in the meeting, including guests and mobile —
 * playback is not desktop-gated (only the record control is). */
export function MeetingAudioClipsPanel() {
  const { t } = useTranslation();
  const toast = useToast();
  const { meetingId, apiToken, clips, clipsLoading, clipsError, refetchClips } =
    useMeetingAudioRecording();
  const isWebmOpusPlayable = useWebmOpusPlayable();
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [playingUrl, setPlayingUrl] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  // Guards the one-shot "refetch a fresh URL and retry" on playback error —
  // at most one retry per playingId, never a retry loop.
  const playErrorRetriedRef = useRef<string | null>(null);

  const handlePlay = async (clip: MeetingAudioClip) => {
    setPendingId(clip.id);
    try {
      const { url } = await roomRecordingApi.clipUrl(clip.id, meetingId, apiToken);
      playErrorRetriedRef.current = null;
      setPlayingId(clip.id);
      setPlayingUrl(url);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("audio.playFailed"));
      // The clip flipped ready right after our fetch — one light refetch,
      // not a retry loop.
      if (err instanceof RoomRecordingApiError && err.status === 409) refetchClips();
    } finally {
      setPendingId(null);
    }
  };

  const handlePlayError = useCallback(async () => {
    if (!playingId) return;
    if (playErrorRetriedRef.current === playingId) {
      toast.error(t("audio.playFailed"));
      setPlayingId(null);
      setPlayingUrl(null);
      playErrorRetriedRef.current = null;
      return;
    }
    playErrorRetriedRef.current = playingId;
    try {
      const { url } = await roomRecordingApi.clipUrl(playingId, meetingId, apiToken);
      setPlayingUrl(url);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("audio.playFailed"));
      setPlayingId(null);
      setPlayingUrl(null);
    }
  }, [playingId, meetingId, apiToken, toast, t]);

  if (clipsLoading) {
    return <LoadingIndicator message={t("audio.loadingMessage")} size={20} minHeight={80} />;
  }

  if (clipsError) {
    return (
      <div style={{ padding: "16px 12px" }}>
        <EmptyState
          icon={<AlertCircle size={32} />}
          title={t("audio.loadFailed")}
          subtitle={clipsError}
        />
        <ButtonGroup
          variant="toolbar"
          size="sm"
          className="justify-center"
          items={[{ id: "retry", label: t("audio.retry"), onClick: refetchClips }]}
        />
      </div>
    );
  }

  if (clips.length === 0) {
    return (
      <div style={{ padding: "16px 12px" }}>
        <EmptyState
          icon={<Mic size={32} />}
          title={t("audio.emptyTitle")}
          subtitle={t("audio.emptySubtitle")}
        />
      </div>
    );
  }

  return (
    <div style={{ padding: "8px var(--space-md)", overflow: "hidden", minWidth: 0 }}>
      {playingUrl && (
        <div
          style={{
            marginBottom: 12,
            borderRadius: "var(--radius-md)",
            overflow: "hidden",
            background: "var(--bg-tertiary)",
            padding: 8,
          }}
        >
          <audio
            src={playingUrl}
            controls
            autoPlay
            onError={() => void handlePlayError()}
            style={{ width: "100%", display: "block" }}
          >
            <track
              kind="captions"
              srcLang="en"
              label={t("audio.englishCaptions")}
              src="data:text/vtt,WEBVTT"
            />
          </audio>
          <ButtonGroup
            variant="toolbar"
            size="sm"
            className="m-1.5"
            items={[
              {
                id: "closePlayer",
                label: t("audio.closePlayer"),
                onClick: () => {
                  setPlayingId(null);
                  setPlayingUrl(null);
                },
              },
            ]}
          />
        </div>
      )}

      {!isWebmOpusPlayable && (
        <div
          style={{
            padding: "0 12px 8px",
            fontSize: "0.78rem",
            color: "var(--text-tertiary)",
          }}
        >
          {t("audio.playbackUnsupportedHint")}
        </div>
      )}

      <div style={{ display: "grid", gap: 4, minWidth: 0 }}>
        {clips.map((clip) => {
          const isReady = clip.status === "ready";
          const isPending = pendingId === clip.id;

          const leadingIcon =
            isReady && isWebmOpusPlayable ? (
              <IconButton
                variant="circle"
                size="md"
                onClick={() => handlePlay(clip)}
                disabled={isPending}
                title={t("audio.playTitle")}
                style={{
                  width: 28,
                  height: 28,
                  background: "var(--accent-purple)",
                  color: "#fff",
                }}
              >
                {isPending ? (
                  <Loader2 size={12} className="animate-spin" />
                ) : (
                  <Play size={12} fill="#fff" />
                )}
              </IconButton>
            ) : isReady ? (
              // Playback unsupported in this browser (iOS, incl. the mobile
              // app's meeting WebView) — a static, non-interactive icon in
              // place of the play button.
              <div
                style={{
                  width: 28,
                  height: 28,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  color: "var(--text-tertiary)",
                }}
              >
                <Mic size={16} />
              </div>
            ) : clip.status === "failed" ? (
              <div
                style={{
                  width: 28,
                  height: 28,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  color: "var(--accent-red)",
                }}
                title={t("audio.status.failed")}
              >
                <AlertCircle size={18} />
              </div>
            ) : (
              <div
                style={{
                  width: 28,
                  height: 28,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  color: "var(--text-tertiary)",
                }}
              >
                <Loader2 size={16} className="animate-spin" />
              </div>
            );

          const startedByLabel = clip.startedByName
            ? t("audio.startedBy", { name: clip.startedByName })
            : t("audio.startedByUnknown");

          const title = (
            <span
              style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, width: "100%" }}
            >
              <span
                style={{
                  flex: 1,
                  minWidth: 0,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {clip.name}
              </span>
              {!isReady && (
                <Badge
                  label={t(`audio.status.${clip.status}`)}
                  color={STATUS_COLORS[clip.status] ?? "var(--accent-gray)"}
                />
              )}
              {clip.partial && <Badge label={t("audio.partialLabel")} color="var(--accent-gray)" />}
            </span>
          );

          const subtitle = (
            <span
              style={{
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                display: "block",
              }}
            >
              {formatDate(clip.startedAt)} &middot; {formatDuration(clip.durationSec)} &middot;{" "}
              {formatSize(clip.fileSize)} &middot; {startedByLabel}
            </span>
          );

          return (
            <EntityListRow
              key={clip.id}
              selected={playingId === clip.id}
              icon={leadingIcon}
              title={title}
              subtitle={subtitle}
              style={{ padding: "8px 12px", gap: 8 }}
            />
          );
        })}
      </div>
    </div>
  );
}
