import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, PermissionsAndroid, Platform, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { WebView } from "react-native-webview";
import { Button } from "@/components/ui/Button";
import { Typography } from "@/components/ui/Typography";
import { colors, spacing } from "@/constants/theme";
import { ApiError, BASE_URL, meetingsApi } from "@/lib/api";
import type { MobileMeetingJoinResponse, StatusPollResponse } from "@/lib/types";
import { useAuthStore } from "@/stores/auth-store";

type MeetingPhase =
  | "joining"
  | "requesting_permissions"
  | "waiting_for_host"
  | "waiting_for_approval"
  | "waiting_for_start"
  | "meeting_ended"
  | "ready"
  | "error";

async function hasNativeMediaPermissions(): Promise<boolean> {
  if (Platform.OS !== "android") return true;

  const [cameraGranted, micGranted] = await Promise.all([
    PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.CAMERA),
    PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO),
  ]);

  return cameraGranted && micGranted;
}

async function requestNativeMediaPermissions(): Promise<string | null> {
  if (Platform.OS !== "android") return null;

  const result = await PermissionsAndroid.requestMultiple([
    PermissionsAndroid.PERMISSIONS.CAMERA,
    PermissionsAndroid.PERMISSIONS.RECORD_AUDIO,
  ]);

  const cameraStatus = result[PermissionsAndroid.PERMISSIONS.CAMERA];
  const micStatus = result[PermissionsAndroid.PERMISSIONS.RECORD_AUDIO];
  const cameraGranted = cameraStatus === PermissionsAndroid.RESULTS.GRANTED;
  const micGranted = micStatus === PermissionsAndroid.RESULTS.GRANTED;

  if (
    cameraStatus === PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN ||
    micStatus === PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN
  ) {
    return "Camera and microphone are blocked. Enable them in the system settings for Expo Go.";
  }

  if (!cameraGranted || !micGranted) {
    return "Camera and microphone permissions are required before joining the meeting.";
  }

  return null;
}

export default function MeetingWebViewScreen() {
  const { meetingId, meetingName } = useLocalSearchParams<{
    meetingId: string;
    meetingName: string;
  }>();
  const meetingTitle = meetingName?.trim() || "Meeting";
  const router = useRouter();
  const user = useAuthStore((s) => s.user);
  const token = useAuthStore((s) => s.token);
  const participantName = user?.name?.trim() ?? "";
  const [phase, setPhase] = useState<MeetingPhase>("joining");
  const [roomToken, setRoomToken] = useState<string | null>(null);
  const [participantId, setParticipantId] = useState<string | null>(null);
  const [role, setRole] = useState<"teacher" | "student" | null>(null);
  const [groupId, setGroupId] = useState<string | null>(null);
  const [scheduledStart, setScheduledStart] = useState<string | null>(null);
  const [opensAt, setOpensAt] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [debugDetails, setDebugDetails] = useState<string | null>(null);

  const applyJoinResult = useCallback(
    (result: MobileMeetingJoinResponse | StatusPollResponse) => {
      if ("participantId" in result && result.participantId) setParticipantId(result.participantId);
      if (result.status === "joined" || result.status === "approved") {
        const nextToken = result.token ?? null;
        const nextGroupId = result.groupId ?? null;
        if (!nextToken || !nextGroupId) {
          setError("Meeting join succeeded but returned incomplete room data.");
          setDebugDetails(JSON.stringify(result));
          setPhase("error");
          return;
        }

        setRoomToken(nextToken);
        setRole(result.role === "teacher" ? "teacher" : "student");
        setGroupId(nextGroupId);
        setError(null);
        setDebugDetails(null);
        setPhase("requesting_permissions");
        return;
      }

      if (result.status === "waiting_for_host" || result.status === "waiting_for_approval") {
        setPhase(result.status);
        setError(null);
        setDebugDetails(null);
        return;
      }

      if (result.status === "waiting_for_start") {
        setPhase("waiting_for_start");
        setScheduledStart(result.scheduledStart ?? null);
        setOpensAt(result.opensAt ?? null);
        setError(null);
        setDebugDetails(null);
        return;
      }

      if (result.status === "host_present") {
        setPhase("joining");
        setError(null);
        setDebugDetails(null);
        return;
      }

      if (result.status === "rejected") {
        setError("Your request to join this meeting was rejected.");
        setPhase("error");
        return;
      }

      if (result.status === "meeting_ended") {
        setPhase("meeting_ended");
        setError(null);
        setDebugDetails(null);
        return;
      }

      setError("Meeting join failed with an unsupported response.");
      setDebugDetails(JSON.stringify(result));
      setPhase("error");
    },
    [meetingId],
  );

  const joinMeeting = useCallback(async () => {
    if (!meetingId) {
      setError("Meeting ID is missing.");
      setDebugDetails("Route params did not include meetingId.");
      setPhase("error");
      return;
    }

    if (!token || !participantName) {
      setError("You need to be signed in before joining the meeting.");
      setDebugDetails(
        `hasAuthToken=${Boolean(token)} participantName=${participantName || "<empty>"}`,
      );
      setPhase("error");
      return;
    }

    setPhase("joining");
    setError(null);
    setDebugDetails(null);

    try {
      const result = await meetingsApi.join(meetingId, participantName);
      applyJoinResult(result);
    } catch (joinError) {
      // The join endpoint now reports "meeting_ended" as a normal 200 body
      // (handled by applyJoinResult like every other status) — this defensive
      // branch only guards against a stale/older server still reporting it
      // via HTTP 410.
      if (
        joinError instanceof ApiError &&
        (joinError.body as { status?: string } | null)?.status === "meeting_ended"
      ) {
        setError(null);
        setDebugDetails(null);
        setPhase("meeting_ended");
        return;
      }

      const message =
        joinError instanceof Error ? joinError.message : "Failed to join the meeting.";
      console.error("[mobile meeting] join failed", {
        meetingId,
        baseUrl: BASE_URL,
        participantName,
        error: joinError,
      });
      setError(message);
      setDebugDetails(`POST /api/mobile/meetings/${meetingId}/join`);
      setPhase("error");
    }
  }, [applyJoinResult, meetingId, participantName, token]);

  useEffect(() => {
    void joinMeeting();
  }, [joinMeeting]);

  useEffect(() => {
    if (phase !== "requesting_permissions") return;

    let cancelled = false;

    const run = async () => {
      try {
        const hasPermissions = await hasNativeMediaPermissions();
        if (cancelled) return;
        if (hasPermissions) setPhase("ready");
      } catch (permissionError) {
        if (cancelled) return;
        console.error("[mobile meeting] native media permission check failed", permissionError);
      }
    };

    void run();

    return () => {
      cancelled = true;
    };
  }, [phase]);

  const requestMediaPermissionsFromUser = useCallback(async () => {
    setError(null);
    setDebugDetails(null);

    try {
      const permissionError = await requestNativeMediaPermissions();
      if (permissionError) {
        setError(permissionError);
        setDebugDetails("Native Android CAMERA or RECORD_AUDIO permission denied.");
        return;
      }

      setPhase("ready");
    } catch (permissionError) {
      const message =
        permissionError instanceof Error
          ? permissionError.message
          : "Failed to request camera and microphone permissions.";
      console.error("[mobile meeting] native media permission request failed", permissionError);
      setError(message);
      setDebugDetails("PermissionsAndroid.requestMultiple failed.");
    }
  }, []);

  // Poll the lightweight /status endpoint while waiting. It now also reports
  // waiting_for_start (schedule-driven, via the meeting row's scheduledStart
  // and the role-appropriate open time), so a single poller covers all three
  // waiting phases instead of the "waiting for start" case re-hitting the
  // full join flow. It can also report meeting_ended once the scheduled
  // window has passed with no teacher present.
  useEffect(() => {
    if (
      phase !== "waiting_for_host" &&
      phase !== "waiting_for_approval" &&
      phase !== "waiting_for_start"
    ) {
      return;
    }

    if (!meetingId || !participantId) {
      return;
    }

    const interval = setInterval(() => {
      void meetingsApi
        .pollStatus(meetingId, participantId)
        .then((result) => {
          if (phase === "waiting_for_start") {
            if (result.status === "waiting_for_start") {
              // Still before the scheduled start — keep the countdown current.
              applyJoinResult(result);
            } else if (result.status === "meeting_ended") {
              // The scheduled window passed with no teacher present — this is
              // terminal, no need to re-run the join flow.
              applyJoinResult(result);
            } else {
              // Scheduled start has passed — re-run the full join flow so the
              // remaining gates (approval/host presence) are evaluated for real.
              void joinMeeting();
            }
            return;
          }
          if (result.status === "host_present") {
            void joinMeeting();
            return;
          }
          applyJoinResult(result);
        })
        .catch(() => {
          // Keep polling until the room becomes available again.
        });
    }, 3000);

    return () => clearInterval(interval);
  }, [applyJoinResult, joinMeeting, meetingId, participantId, phase]);

  const meetingUrl = useMemo(() => {
    if (!meetingId || !participantName || !roomToken || !role || !groupId) {
      return null;
    }

    const hashParams = new URLSearchParams({
      // RTK meeting join token — used ONLY to init the RealtimeKit SDK
      // (VideoRoom's `token` prop -> initMeeting({ authToken })). This is
      // NOT a credential the web page's own APIs accept.
      mobileToken: roomToken,
      participantName,
      role,
      groupId,
      autoStartMedia: "1",
      mobileMode: "1",
    });
    // The Better Auth session token (same one already used as the Bearer
    // header for every REST call in lib/api.ts). The page needs this
    // separately from mobileToken to exchange it for a signed
    // participantToken via POST /api/room/participant-token (see
    // app/meet/[key]/page.tsx) — that route authenticates via
    // getSessionFromRequest, which only understands a real Better Auth
    // session/bearer token, not an RTK token. Omitted if we somehow don't
    // have one; the exchange effect on the page side is non-blocking, so
    // the meeting itself still loads, just without the in-meeting
    // recording indicator/playback.
    if (token) {
      hashParams.set("sessionToken", token);
    }
    // The stable server-minted participantId returned by our own
    // /api/mobile/meetings/[meetingId]/join (and status poll) call above —
    // set into `participantId` state by applyJoinResult. The web page's
    // participant-token exchange effect (app/meet/[key]/page.tsx) requires
    // this alongside sessionToken: it's the room-store key the in-memory
    // room's `participants`/live-presence check is keyed by, and without it
    // that effect never fires, so the WebView never obtains a
    // participantToken and in-meeting recording status/playback stays
    // blocked. sessionToken alone is not enough.
    if (participantId) {
      hashParams.set("participantId", participantId);
    }

    return `${BASE_URL}/meet/${encodeURIComponent(meetingId)}#${hashParams.toString()}`;
  }, [groupId, meetingId, participantId, participantName, role, roomToken, token]);

  // The web meeting UI navigates to /lobby when the user leaves (the in-meeting
  // "Leave" control), when the meeting ends, or when they're kicked. In the
  // mobile shell that should pop back to the native meeting screen instead of
  // rendering the web lobby inside the WebView. Returning false also cancels the
  // navigation so the lobby page never flashes (iOS).
  const leavingRef = useRef(false);
  const handleWebNavigation = useCallback(
    (url: string): boolean => {
      if (/\/lobby(\/|\?|#|$)/.test(url)) {
        if (!leavingRef.current) {
          leavingRef.current = true;
          router.back();
        }
        return false;
      }
      return true;
    },
    [router],
  );

  if (phase !== "ready" || !meetingUrl) {
    return (
      <SafeAreaView style={styles.stateScreen}>
        <View style={styles.topBar}>
          <Typography variant="overline" tone="tertiary">
            Concerto
          </Typography>
          <Typography variant="titleLg" numberOfLines={1} style={styles.topBarMeeting}>
            {meetingTitle}
          </Typography>
        </View>
        <View style={styles.stateBody}>
          {phase !== "meeting_ended" && (
            <ActivityIndicator color={colors.accentPurple} size="large" />
          )}
          <Typography variant="titleLg" style={styles.stateTitle}>
            {phase === "waiting_for_host"
              ? "Waiting for the host"
              : phase === "waiting_for_approval"
                ? "Waiting for approval"
                : phase === "waiting_for_start"
                  ? "Meeting hasn't started yet"
                  : phase === "meeting_ended"
                    ? "This meeting has ended"
                    : phase === "requesting_permissions"
                      ? "Checking media permissions"
                      : phase === "error"
                        ? "Could not open the meeting"
                        : "Joining meeting"}
          </Typography>
          <Typography variant="body" tone="secondary" style={styles.stateMessage}>
            {phase === "waiting_for_host"
              ? "The meeting room will open as soon as a teacher joins."
              : phase === "waiting_for_approval"
                ? "Your request is pending approval."
                : phase === "waiting_for_start"
                  ? // Displayed text always uses scheduledStart (the meeting's actual
                    // advertised start time) — never opensAt, which is 5 minutes earlier
                    // for teachers/admins and would misreport the start time to them.
                    // opensAt is reserved for countdown/retry logic (see
                    // app/meet/WaitingForStartPhase.tsx for the web equivalent split)
                    // and only used here as a fallback before scheduledStart resolves.
                    (scheduledStart ?? opensAt)
                    ? `This meeting is scheduled to start at ${new Date((scheduledStart ?? opensAt) as string).toLocaleString()}.`
                    : "This meeting hasn't started yet."
                  : phase === "meeting_ended"
                    ? "This meeting has already ended."
                    : phase === "requesting_permissions"
                      ? "Requesting camera and microphone access."
                      : (error ?? "Preparing the meeting room and media access.")}
          </Typography>
          {debugDetails ? (
            <Typography variant="caption" tone="tertiary" style={styles.debugDetails}>
              {debugDetails}
            </Typography>
          ) : null}
          {phase === "requesting_permissions" ? (
            <View style={styles.retryButton}>
              <Button
                title="Allow camera and microphone"
                onPress={() => void requestMediaPermissionsFromUser()}
                variant="primary"
              />
            </View>
          ) : null}
          {phase === "error" ? (
            <View style={styles.retryButton}>
              <Button title="Retry" onPress={() => void joinMeeting()} variant="primary" />
            </View>
          ) : null}
          {phase === "meeting_ended" ? (
            <View style={styles.retryButton}>
              <Button title="Back" onPress={() => router.back()} variant="primary" />
            </View>
          ) : null}
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.container}>
      <View style={styles.meetingHeader}>
        <View style={styles.meetingHeaderTitle}>
          <Typography variant="overline" tone="tertiary">
            In meeting
          </Typography>
          <Typography variant="titleMd" numberOfLines={1}>
            {meetingTitle}
          </Typography>
        </View>
      </View>
      <WebView
        source={{
          uri: meetingUrl,
          headers: token ? { Authorization: `Bearer ${token}` } : undefined,
        }}
        style={styles.webview}
        javaScriptEnabled
        domStorageEnabled
        // iOS: cancels the /lobby navigation before it loads (no flash).
        onShouldStartLoadWithRequest={(req) => handleWebNavigation(req.url)}
        // Android: JS-initiated location changes don't hit onShouldStartLoadWithRequest,
        // so catch the leave here and pop natively.
        onNavigationStateChange={(navState) => handleWebNavigation(navState.url)}
        mediaPlaybackRequiresUserAction={false}
        allowsInlineMediaPlayback
        mediaCapturePermissionGrantType="grant"
        onPermissionRequest={(request: any) => request.grant(request.resources)}
        onError={(event) => {
          const { nativeEvent } = event;
          console.error("[mobile meeting] webview error", nativeEvent);
          setError(nativeEvent.description || "The meeting page failed to load.");
          setDebugDetails(`WebView error code=${nativeEvent.code}`);
          setPhase("error");
        }}
        onHttpError={(event) => {
          const { nativeEvent } = event;
          console.error("[mobile meeting] webview http error", nativeEvent);
          setError(`The meeting page returned HTTP ${nativeEvent.statusCode}.`);
          setDebugDetails(`WebView HTTP error status=${nativeEvent.statusCode}`);
          setPhase("error");
        }}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.bgPrimary,
  },
  meetingHeader: {
    backgroundColor: colors.bgPrimary,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSubtle,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: spacing.md,
  },
  meetingHeaderTitle: {
    flexShrink: 1,
  },
  stateScreen: {
    flex: 1,
    backgroundColor: colors.bgPrimary,
  },
  topBar: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.lg,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSubtle,
  },
  topBarMeeting: {
    marginTop: spacing.xs,
  },
  stateBody: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: spacing.xl,
  },
  stateTitle: {
    marginTop: spacing.lg,
    textAlign: "center",
  },
  stateMessage: {
    marginTop: spacing.sm,
    textAlign: "center",
  },
  debugDetails: {
    marginTop: spacing.md,
    textAlign: "center",
  },
  retryButton: {
    marginTop: spacing.xl,
  },
  webview: {
    flex: 1,
    backgroundColor: colors.bgPrimary,
  },
});
