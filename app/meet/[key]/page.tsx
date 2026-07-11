"use client";

import { useParams, useSearchParams } from "next/navigation";
import { type FormEvent, Suspense, useEffect, useRef, useState } from "react";
import { AppHeader } from "@/components/AppHeader";
import { LoadingIndicator } from "@/components/ui/loading-state";
import VideoRoom from "@/components/VideoRoom";
import { useTranslation } from "@/hooks/useTranslation";
import { useRouter } from "@/i18n/navigation";
import { roomApi } from "@/lib/api-client";
import { useSession } from "@/lib/auth-client";
import type { Role } from "@/types/room";
import ErrorPhase from "../ErrorPhase";
import MeetingEndedPhase from "../MeetingEndedPhase";
import NameEntryPhase from "../NameEntryPhase";
import WaitingForApprovalPhase from "../WaitingForApprovalPhase";
import WaitingForHostPhase from "../WaitingForHostPhase";
import WaitingForStartPhase from "../WaitingForStartPhase";

export default function MeetKeyPage() {
  return (
    <Suspense>
      <MeetContent />
    </Suspense>
  );
}

function MeetContent() {
  const router = useRouter();
  const { t } = useTranslation();
  const params = useParams<{ key: string }>();
  const searchParams = useSearchParams();
  const { data: authSession, isPending: authPending } = useSession();
  const meetingId = params.key ?? "";
  const guestName = searchParams.get("name") || undefined;
  const [phase, setPhase] = useState<
    | "init"
    | "joining"
    | "guestJoining"
    | "nameEntry"
    | "room"
    | "error"
    | "waitingForHost"
    | "waitingForApproval"
    | "waitingForStart"
    | "ended"
  >("init");
  const [participantName, setParticipantName] = useState("");
  const [participantId, setParticipantId] = useState<string | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [role, setRole] = useState<Role | null>(null);
  const [groupId, setGroupId] = useState<string | null>(null);
  // Signed in-meeting participant token — arrives via join/guest-join, or the
  // waiting-room "approved" branch of /api/room/status. Gates the in-meeting
  // recording GETs and the guest websocket upgrade (see
  // components/audio/MeetingAudioRecording.tsx).
  const [participantToken, setParticipantToken] = useState<string | null>(null);
  // Mobile-only: the Better Auth session token forwarded by the WebView shell
  // (expo-app/app/(main)/meeting-webview.tsx's `sessionToken` hash param).
  // Distinct from `token` above, which in mobile mode holds the RTK
  // meeting-join token (VideoRoom's RTK `authToken`) — that token is not a
  // Better Auth credential and cannot authenticate the participant-token
  // exchange below.
  const [mobileSessionToken, setMobileSessionToken] = useState<string | null>(null);
  const [scheduledStart, setScheduledStart] = useState<string | null>(null);
  const [opensAt, setOpensAt] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [autoJoinAttempt, setAutoJoinAttempt] = useState(false);
  const [initialized, setInitialized] = useState(false);
  const [startMediaOnLoad, setStartMediaOnLoad] = useState(false);
  const [mobileMode, setMobileMode] = useState(false);
  // Track the join mode so polling can re-trigger join correctly
  const joinModeRef = useRef<"joining" | "guestJoining">("joining");

  useEffect(() => {
    if (!meetingId) router.replace("/dashboard");
  }, [meetingId, router]);

  useEffect(() => {
    if (!meetingId || initialized || typeof window === "undefined") return;

    const rawHash = window.location.hash.startsWith("#") ? window.location.hash.slice(1) : "";
    const hashParams = new URLSearchParams(rawHash);
    const mobileToken = hashParams.get("mobileToken");
    const mobileParticipantName = hashParams.get("participantName");
    const mobileRole = hashParams.get("role");
    const mobileGroupId = hashParams.get("groupId");
    // The Better Auth session token the WebView shell forwards alongside the
    // RTK mobileToken above (see expo-app/.../meeting-webview.tsx's
    // `sessionToken` hash param). Kept separate from `token`/RTK-token —
    // used only as the Bearer credential for the participant-token exchange
    // effect below.
    const mobileSessionTokenParam = hashParams.get("sessionToken");
    // The stable server-minted participantId the mobile app got back from
    // its own /api/mobile/meetings/[meetingId]/join call (see
    // expo-app/app/(main)/meeting-webview.tsx's `participantId` hash param).
    // Required — alongside mobileSessionTokenParam above — by the
    // participant-token exchange effect below: that effect authenticates via
    // mobileSessionToken but the in-memory room's live-presence check is
    // keyed by participantId, not display name, so without this the exchange
    // never fires and the WebView never gets a participantToken.
    const mobileParticipantIdParam = hashParams.get("participantId");
    // Defensive/forward-compatible: the mobile app's join call
    // (app/api/mobile/meetings/[meetingId]/join & .../status) does not yet
    // mint/forward a signed participantToken the way roomApi.join/guestJoin
    // and the waiting-room "approved" branch do, so this is absent today.
    // Read it anyway so this path picks it up for free once that's added —
    // until then, mobile/WebView users get their participantToken via the
    // exchange effect below instead.
    const mobileParticipantToken = hashParams.get("participantToken");

    if (!mobileToken || !mobileParticipantName || !mobileGroupId) {
      return;
    }

    setParticipantName(mobileParticipantName);
    setToken(mobileToken);
    setRole(mobileRole === "teacher" ? "teacher" : "student");
    setGroupId(mobileGroupId);
    if (mobileParticipantIdParam) setParticipantId(mobileParticipantIdParam);
    if (mobileParticipantToken) setParticipantToken(mobileParticipantToken);
    if (mobileSessionTokenParam) setMobileSessionToken(mobileSessionTokenParam);
    setErrorMessage(null);
    setAutoJoinAttempt(false);
    setStartMediaOnLoad(hashParams.get("autoStartMedia") === "1");
    setMobileMode(hashParams.get("mobileMode") === "1");
    setPhase("room");
    setInitialized(true);

    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
  }, [initialized, meetingId]);

  // Mobile WebView sessions above arrive over a sessionless page (auth via
  // hash params only, no cookie) and — until the mobile app forwards a
  // signed participantToken of its own — have nothing to authenticate the
  // in-meeting recording GETs with (see components/audio/MeetingAudioRecording.tsx
  // and lib/meeting-read-auth.ts). Exchange the Better Auth session token
  // forwarded via the `sessionToken` hash param (mobileSessionToken state —
  // NOT `token`, which in mobile mode holds the RTK meeting-join token and
  // cannot authenticate this route) for a participant token via
  // /api/room/participant-token. Non-blocking: failure just means the
  // recording panel has no data — the meeting itself is unaffected.
  useEffect(() => {
    if (
      !mobileMode ||
      phase !== "room" ||
      !mobileSessionToken ||
      participantToken ||
      !meetingId ||
      !participantId
    )
      return;
    let cancelled = false;
    (async () => {
      try {
        const response = await fetch("/api/room/participant-token", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${mobileSessionToken}`,
          },
          // The in-memory room knows this user by the display name they
          // actually joined with (participantName state, set from the
          // mobile hash params above or the name-entry form) — not
          // necessarily their account name. The route's live-presence check
          // requires the two to match, so this must be the join name, not
          // left to default to the session's account name.
          body: JSON.stringify({ meetingId, participantId, participantName }),
        });
        if (!response.ok || cancelled) return;
        const data = await response.json();
        if (!cancelled && data?.participantToken) {
          setParticipantToken(data.participantToken);
        }
      } catch (error) {
        console.error("Failed to exchange session token for participant token:", error);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    mobileMode,
    phase,
    mobileSessionToken,
    participantToken,
    meetingId,
    participantId,
    participantName,
  ]);

  useEffect(() => {
    if (!meetingId || initialized) return;
    let cancelled = false;
    (async () => {
      const stored = sessionStorage.getItem("concerto-session");
      if (stored) {
        sessionStorage.removeItem("concerto-session");
        try {
          const session = JSON.parse(stored);
          // Only use the stored name to skip name-entry; always re-join to get a
          // fresh token tied to the current RTK meeting.
          if (session?.meetingId === meetingId && session?.participantName && !cancelled) {
            setParticipantName(session.participantName);
          }
        } catch {
          // Ignore invalid session payload.
        }
      }
      // Wait for the auth check to resolve before deciding the join mode. A
      // signed-in user can still land here via a `?name=` deep link
      // (guestName) — e.g. a shared quick-join link — and MUST go through the
      // authenticated join flow (roomApi.join), never guest-join: guest-join
      // records no userId on the waiting-room entry, so if the meeting
      // requires approval, canClaimApprovedToken (lib/room-store.ts) can
      // never let a signed-in poller claim that unbound approval and
      // app/api/room/status 403s them forever. guestName is only meant as a
      // convenience for genuinely signed-out visitors, so the authenticated
      // branch takes priority over it whenever a session exists.
      if (authPending) return;

      const userName = authSession?.user?.name ?? null;
      if (userName) {
        if (!cancelled) {
          setParticipantName(userName);
          setAutoJoinAttempt(true);
          setPhase("joining");
          joinModeRef.current = "joining";
        }
        setInitialized(true);
        return;
      }

      if (guestName) {
        if (!cancelled) {
          setParticipantName(guestName);
          setPhase("guestJoining");
          joinModeRef.current = "guestJoining";
        }
        setInitialized(true);
        return;
      }

      if (!cancelled) setPhase("nameEntry");
      setInitialized(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [meetingId, initialized, guestName, authPending, authSession]);

  useEffect(() => {
    if (!meetingId) return;
    let cancelled = false;
    const run = async () => {
      try {
        const result =
          phase === "guestJoining"
            ? await roomApi.guestJoin({ meetingId, participantName })
            : await roomApi.join({ meetingId, participantName });
        if (cancelled) return;
        setParticipantId(result.participantId ?? null);

        if (result.status === "waiting_for_host") {
          setPhase("waitingForHost");
          return;
        }
        if (result.status === "waiting_for_approval") {
          setPhase("waitingForApproval");
          return;
        }
        if (result.status === "waiting_for_start") {
          setScheduledStart(result.scheduledStart ?? null);
          setOpensAt(result.opensAt ?? null);
          setPhase("waitingForStart");
          return;
        }
        if (result.status === "meeting_ended") {
          setPhase("ended");
          return;
        }

        setToken(result.token ?? null);
        setRole((result.role || "student") as Role);
        setGroupId(result.groupId ?? null);
        setParticipantToken(result.participantToken ?? null);
        setErrorMessage(null);
        setPhase("room");
      } catch (error) {
        if (cancelled) return;
        const message = error instanceof Error ? error.message : t("room.error.generic");
        if (phase === "joining" && autoJoinAttempt) {
          setPhase("nameEntry");
          return;
        }
        if (phase === "guestJoining") {
          // Private meeting blocks guests — show error page, not name re-entry
          if (message.includes("private") || message.includes("group member")) {
            setErrorMessage(t("room.error.privateMeeting"));
            setPhase("error");
            return;
          }
          setErrorMessage(message);
          setPhase("nameEntry");
          return;
        }
        // Group membership required
        if (message.includes("Group membership required")) {
          setErrorMessage(t("room.error.notGroupMember"));
          setPhase("error");
          return;
        }
        setErrorMessage(message);
        setPhase("error");
      } finally {
        setAutoJoinAttempt(false);
      }
    };
    if ((phase === "joining" || phase === "guestJoining") && participantName) {
      run();
    }
    return () => {
      cancelled = true;
    };
  }, [phase, meetingId, participantName, autoJoinAttempt, t]);

  // Polling effect: while in a waiting phase, poll /api/room/status every 3s.
  // This covers waitingForHost/waitingForApproval (room-state driven) and
  // waitingForStart (schedule-driven, via meetingRow.scheduledStart/scheduledDurationMinutes)
  // — so we don't need to re-hit the full join flow every tick just to find out
  // whether the scheduled time has passed (or the meeting has ended).
  useEffect(() => {
    if (
      (phase !== "waitingForHost" &&
        phase !== "waitingForApproval" &&
        phase !== "waitingForStart") ||
      !meetingId ||
      !participantId
    ) {
      return;
    }

    let cancelled = false;

    const poll = async () => {
      try {
        const result = await roomApi.pollStatus({ meetingId, participantId });
        if (cancelled) return;

        if (result.status === "approved") {
          setToken(result.token ?? null);
          setRole((result.role || "student") as Role);
          setGroupId(result.groupId ?? null);
          setParticipantToken(result.participantToken ?? null);
          setPhase("room");
          return;
        }
        if (result.status === "rejected") {
          setErrorMessage(t("room.error.rejected"));
          setPhase("error");
          return;
        }
        if (result.status === "meeting_ended") {
          setPhase("ended");
          return;
        }
        if (phase === "waitingForStart") {
          if (result.status === "waiting_for_start") {
            // Still before the scheduled start — keep the countdown current.
            setScheduledStart(result.scheduledStart ?? null);
            setOpensAt(result.opensAt ?? null);
          } else {
            // Scheduled start has passed — re-run the full join flow so the
            // remaining gates (approval/host presence) are evaluated for real.
            setPhase(joinModeRef.current);
          }
          return;
        }
        if (result.status === "host_present") {
          // Host arrived, re-trigger join
          setPhase(joinModeRef.current);
        }
        // Otherwise stay in waiting phase
      } catch {
        // Ignore polling errors — keep waiting
      }
    };

    const interval = setInterval(poll, 3000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [phase, meetingId, participantId, t]);

  // Persist session to sessionStorage so it survives page refreshes
  useEffect(() => {
    if (phase !== "room" || !token) return;
    const save = () => {
      sessionStorage.setItem(
        "concerto-session",
        JSON.stringify({ token, meetingId, participantName, role, groupId }),
      );
    };
    window.addEventListener("beforeunload", save);
    return () => window.removeEventListener("beforeunload", save);
  }, [phase, token, meetingId, participantName, role, groupId]);

  if (phase === "room" && token && role && groupId) {
    return (
      <VideoRoom
        token={token}
        meetingId={meetingId}
        participantName={participantName}
        role={role}
        groupId={groupId}
        participantToken={participantToken}
        startMediaOnLoad={startMediaOnLoad}
        mobileMode={mobileMode}
        onLeave={() => {
          window.location.href = "/lobby";
        }}
        onRoomStateChange={(roomState: string) => {
          if (roomState === "kicked") {
            window.location.href = "/lobby?kicked=true";
          }
        }}
      />
    );
  }

  if (phase === "joining" || phase === "guestJoining" || phase === "init") {
    return (
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          minHeight: "100vh",
          background: "var(--bg-primary)",
        }}
      >
        <AppHeader mode="meet" />
        <LoadingIndicator
          message={t("room.joining")}
          minHeight="100%"
          containerStyle={{ flex: 1 }}
        />
      </div>
    );
  }

  if (phase === "waitingForHost") {
    return <WaitingForHostPhase onBack={() => router.push("/dashboard")} />;
  }

  if (phase === "waitingForApproval") {
    return <WaitingForApprovalPhase onBack={() => router.push("/dashboard")} />;
  }

  if (phase === "waitingForStart") {
    return (
      <WaitingForStartPhase
        scheduledStart={scheduledStart}
        opensAt={opensAt}
        onBack={() => router.push("/dashboard")}
      />
    );
  }

  if (phase === "ended") {
    return <MeetingEndedPhase onBack={() => router.push("/dashboard")} />;
  }

  if (phase === "error") {
    return (
      <ErrorPhase
        message={errorMessage || t("room.error.generic")}
        onRetry={() => setPhase("nameEntry")}
        onBack={() => router.push("/dashboard")}
      />
    );
  }

  return (
    <NameEntryPhase
      meetingId={meetingId}
      participantName={participantName}
      onParticipantNameChange={setParticipantName}
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        if (participantName) {
          setAutoJoinAttempt(false);
          const mode = authSession ? "joining" : "guestJoining";
          joinModeRef.current = mode;
          setPhase(mode);
        }
      }}
      onBack={() => router.push("/dashboard")}
    />
  );
}
