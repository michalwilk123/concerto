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
import { isTeacher, type Role } from "@/types/room";
import ErrorPhase from "../ErrorPhase";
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
  >("init");
  const [participantName, setParticipantName] = useState("");
  const [token, setToken] = useState<string | null>(null);
  const [role, setRole] = useState<Role | null>(null);
  const [groupId, setGroupId] = useState<string | null>(null);
  const [scheduledStart, setScheduledStart] = useState<string | null>(null);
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

    if (!mobileToken || !mobileParticipantName || !mobileGroupId) {
      return;
    }

    setParticipantName(mobileParticipantName);
    setToken(mobileToken);
    setRole(mobileRole === "teacher" ? "teacher" : "student");
    setGroupId(mobileGroupId);
    setErrorMessage(null);
    setAutoJoinAttempt(false);
    setStartMediaOnLoad(hashParams.get("autoStartMedia") === "1");
    setMobileMode(hashParams.get("mobileMode") === "1");
    setPhase("room");
    setInitialized(true);

    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
  }, [initialized, meetingId]);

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
      if (guestName) {
        if (!cancelled) {
          setParticipantName(guestName);
          setPhase("guestJoining");
          joinModeRef.current = "guestJoining";
        }
        setInitialized(true);
        return;
      }
      if (!authPending) {
        const userName = authSession?.user?.name ?? null;
        if (userName && !cancelled) {
          setParticipantName(userName);
          setAutoJoinAttempt(true);
          setPhase("joining");
          joinModeRef.current = "joining";
        } else if (!cancelled) {
          setPhase("nameEntry");
        }
        setInitialized(true);
      }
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
          setPhase("waitingForStart");
          return;
        }

        setToken(result.token ?? null);
        setRole((result.role || "student") as Role);
        setGroupId(result.groupId ?? null);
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
  // waitingForStart (schedule-driven, via meetingRow.entryPolicy/scheduledStart)
  // — so we don't need to re-hit the full join flow every tick just to find out
  // whether the scheduled time has passed.
  useEffect(() => {
    if (
      (phase !== "waitingForHost" &&
        phase !== "waitingForApproval" &&
        phase !== "waitingForStart") ||
      !meetingId ||
      !participantName
    ) {
      return;
    }

    let cancelled = false;

    const poll = async () => {
      try {
        const result = await roomApi.pollStatus({ meetingId, participantName });
        if (cancelled) return;

        if (result.status === "approved") {
          setToken(result.token ?? null);
          setRole((result.role || "student") as Role);
          setGroupId(result.groupId ?? null);
          setPhase("room");
          return;
        }
        if (result.status === "rejected") {
          setErrorMessage(t("room.error.rejected"));
          setPhase("error");
          return;
        }
        if (phase === "waitingForStart") {
          if (result.status === "waiting_for_start") {
            // Still before the scheduled start — keep the countdown current.
            setScheduledStart(result.scheduledStart ?? null);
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
  }, [phase, meetingId, participantName, t]);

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
        onBack={() => router.push("/dashboard")}
      />
    );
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
