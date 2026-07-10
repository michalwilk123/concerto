"use client";

import {
  RealtimeKitProvider,
  useRealtimeKitClient,
  useRealtimeKitMeeting,
  useRealtimeKitSelector,
} from "@cloudflare/realtimekit-react";
import {
  RtkCameraToggle,
  RtkDialog,
  RtkGrid,
  RtkMicToggle,
  RtkParticipantsAudio,
  RtkRecordingIndicator,
  RtkRecordingToggle,
  RtkScreenShareToggle,
  RtkSettings,
} from "@cloudflare/realtimekit-react-ui";
import { LogOut, Settings as SettingsIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  MeetingAudioClipsPanel,
  MeetingAudioIndicator,
  MeetingAudioProvider,
  MeetingAudioRecordControl,
} from "@/components/audio/MeetingAudioRecording";
import { ChatProvider } from "@/components/chat/ChatProvider";
import { MeetChatPanel } from "@/components/chat/MeetChatPanel";
import { FileBrowserPanel } from "@/components/files/FileBrowserPanel";
import { ButtonGroup } from "@/components/ui/button-group";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useTranslation } from "@/hooks/useTranslation";
import { useWaitingRoom } from "@/hooks/useWaitingRoom";
import { meetingsApi } from "@/lib/api-client";
import { useSession } from "@/lib/auth-client";
import { useFileManagerStore } from "@/stores/file-manager-store";
import { useRoomStore } from "@/stores/room-store";
import type { Role, RoomParticipant } from "@/types/room";
import { isTeacher, presetToRole } from "@/types/room";
import { AppHeader } from "./AppHeader";
import MobileTabBar from "./MobileTabBar";
import ParticipantMenu from "./ParticipantMenu";
import Sidebar from "./Sidebar";
import { useToast } from "./Toast";
import WaitingRoomPanel from "./WaitingRoomPanel";

interface VideoRoomProps {
  token: string;
  meetingId: string;
  participantName: string;
  role: Role;
  groupId: string;
  /** Signed in-meeting participant token (join/guest-join/status-approved) —
   * gates the in-meeting recording GETs and the guest websocket upgrade. */
  participantToken?: string | null;
  startMediaOnLoad?: boolean;
  mobileMode?: boolean;
  onLeave: () => void;
  onRoomStateChange: (roomState: string) => void;
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "Unknown meeting initialization error";
}

function isMissingAudioOutputError(error: unknown): boolean {
  const message = getErrorMessage(error).toLowerCase();
  return (
    message.includes("err1608") ||
    message.includes("localmediahandler") ||
    message.includes("no audio output devices") ||
    message.includes("no speaker")
  );
}

function RoomContent({
  meetingId,
  participantName,
  role,
  groupId,
  participantToken,
  onLeave,
  hasAudioOutput,
  mobileMode = false,
}: Omit<VideoRoomProps, "token" | "onRoomStateChange"> & { hasAudioOutput: boolean }) {
  const { meeting } = useRealtimeKitMeeting();
  const selfPresetName = useRealtimeKitSelector((m) => m.self.presetName);
  const joinedParticipants = useRealtimeKitSelector((m) => m.participants.joined.toArray());
  const canRecord = useRealtimeKitSelector((m) => m.self.permissions.canRecord);
  const recordingState = useRealtimeKitSelector((m) => m.recording.recordingState);

  const { sidebarOpen, setSidebarOpen, activeTab, setActiveTab, initialize, setRole } =
    useRoomStore();
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const { data: session } = useSession();
  const [roomDescription, setRoomDescription] = useState("");
  const [lastSavedRoomDescription, setLastSavedRoomDescription] = useState("");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const toast = useToast();
  const lastRecordingStateRef = useRef<string | null>(null);

  const currentRole: Role = selfPresetName ? presetToRole(selfPresetName) : role;
  const isTeacherRole = isTeacher(currentRole);
  const { waiting, removeParticipant } = useWaitingRoom(meetingId, currentRole);
  const isAdmin = session?.user.role === "admin";

  const copyRoomLink = () => {
    const url = `${window.location.origin}/meet/${meetingId}`;
    navigator.clipboard.writeText(url);
    toast.success(t("video.roomLinkCopied"));
  };

  useEffect(() => {
    initialize(meetingId, participantName, role, groupId);
  }, [meetingId, participantName, role, groupId, initialize]);

  // Preload the meeting file list at meeting start so opening the Files tab is
  // instant. The store persists across panel unmounts and FileBrowserPanel skips
  // its own fetch when currentMeetingId already matches.
  useEffect(() => {
    if (!meetingId) return;
    const store = useFileManagerStore.getState();
    if (store.currentMeetingId !== meetingId) {
      store.setCurrentMeetingId(meetingId);
      store.fetchContents(null);
    }
  }, [meetingId]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const meetingData = await meetingsApi.get(meetingId);
        if (cancelled) return;
        setRoomDescription(meetingData.name);
        setLastSavedRoomDescription(meetingData.name);
      } catch {
        if (cancelled) return;
        setRoomDescription(meetingId);
        setLastSavedRoomDescription(meetingId);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [meetingId]);

  useEffect(() => {
    setRole(currentRole);
  }, [currentRole, setRole]);

  useEffect(() => {
    if (isMobile) setActiveTab("video");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const persistMeetingName = async () => {
    if (!isAdmin) return;
    const nextName = roomDescription.trim();
    if (!nextName) {
      setRoomDescription(lastSavedRoomDescription);
      return;
    }
    if (nextName === lastSavedRoomDescription) return;

    try {
      const updated = await meetingsApi.patch(meetingId, { name: nextName });
      setRoomDescription(updated.name);
      setLastSavedRoomDescription(updated.name);
    } catch {
      setRoomDescription(lastSavedRoomDescription);
      toast.error(t("meetings.updateFailed"));
    }
  };

  // Build participants list for sidebar
  const sidebarParticipants: RoomParticipant[] = [
    { id: meeting.self.id, name: participantName, presetName: selfPresetName },
    ...joinedParticipants.map((p) => ({
      id: p.id,
      name: p.name,
      presetName: p.presetName,
    })),
  ];

  useEffect(() => {
    if (!recordingState) return;
    if (lastRecordingStateRef.current === null) {
      lastRecordingStateRef.current = recordingState;
      return;
    }
    if (lastRecordingStateRef.current === recordingState) return;
    lastRecordingStateRef.current = recordingState;

    if (recordingState === "RECORDING") {
      toast.success(t("video.recordingStarted"));
    } else if (recordingState === "PAUSED") {
      toast.warning(t("video.recordingPaused"));
    } else if (recordingState === "IDLE") {
      toast.info(t("video.recordingStopped"));
    }
  }, [recordingState, t, toast]);

  return (
    <ChatProvider meetingId={meetingId} participantName={participantName}>
      <MeetingAudioProvider
        meetingId={meetingId}
        meeting={meeting}
        participantToken={participantToken}
      >
        <div
          style={{
            height: "100dvh",
            display: "flex",
            flexDirection: "column",
            background: "var(--bg-primary)",
          }}
        >
          {!mobileMode && (
            <AppHeader
              mode="room"
              meetingId={meetingId}
              roomDescription={roomDescription}
              onRoomDescriptionChange={setRoomDescription}
              participantName={participantName}
              participantRole={currentRole}
              canEditDescription={isAdmin}
              onRoomDescriptionBlur={persistMeetingName}
              sidebarOpen={sidebarOpen}
              onSidebarToggle={() => setSidebarOpen(!sidebarOpen)}
              onCopyLink={copyRoomLink}
            />
          )}

          {/* Visible to everyone (guests/students/mobile incl.) whenever an
            audio recording is active — always mounted regardless of the
            active mobile tab, unlike the video-grid corner controls below. */}
          <MeetingAudioIndicator />

          <div
            style={{
              flex: 1,
              display: "flex",
              flexDirection: isMobile ? "column" : "row",
              overflow: "hidden",
            }}
          >
            <div
              style={{
                flex: 1,
                display: "flex",
                flexDirection: "column",
                overflow: "hidden",
                minWidth: 0,
              }}
            >
              {/* Video grid — hidden via display:none when viewing a tab on mobile */}
              <div
                style={{
                  flex: 1,
                  overflow: "hidden",
                  display: isMobile && activeTab !== "video" ? "none" : "block",
                }}
              >
                <div style={{ position: "relative", height: "100%", width: "100%" }}>
                  <RtkGrid meeting={meeting} style={{ height: "100%", width: "100%" }} />
                  <div
                    style={{
                      position: "absolute",
                      top: 12,
                      right: 12,
                      display: "flex",
                      alignItems: "center",
                      gap: 8,
                      zIndex: 10,
                    }}
                  >
                    <RtkRecordingIndicator meeting={meeting} />
                    {canRecord ? (
                      <RtkRecordingToggle
                        meeting={meeting}
                        onRtkApiError={(event) => {
                          const detail = event?.detail;
                          const message = detail?.message || t("video.recordingStateFailed");
                          toast.error(message);
                        }}
                      />
                    ) : null}
                  </div>
                </div>
              </div>

              {/* Mobile tab panels */}
              {isMobile && activeTab === "participants" && (
                <div style={{ flex: 1, overflow: "auto", minHeight: 0 }}>
                  <ParticipantMenu participants={sidebarParticipants} />
                </div>
              )}
              {isMobile && activeTab === "files" && meetingId && groupId && (
                <div style={{ flex: 1, overflow: "auto", minHeight: 0 }}>
                  <FileBrowserPanel
                    key={`files-${meetingId}`}
                    meetingId={meetingId}
                    groupId={groupId}
                    allowManage={isTeacherRole}
                    showCreateFolderButton={isTeacherRole}
                    compact
                    ancestors={[]}
                  />
                </div>
              )}
              {isMobile && activeTab === "waitingRoom" && meetingId && (
                <WaitingRoomPanel
                  meetingId={meetingId}
                  waiting={waiting}
                  onParticipantHandled={removeParticipant}
                />
              )}
              {isMobile && activeTab === "audio" && meetingId && (
                <div style={{ flex: 1, overflow: "auto", minHeight: 0 }}>
                  <MeetingAudioClipsPanel />
                </div>
              )}
              {/* Mobile chat — always mounted to preserve WebSocket */}
              {isMobile && meetingId && (
                <div
                  style={{
                    flex: activeTab === "chat" ? 1 : 0,
                    display: activeTab === "chat" ? "flex" : "none",
                    minHeight: 0,
                  }}
                >
                  <MeetChatPanel />
                </div>
              )}

              {/* Mobile tab bar */}
              {isMobile && (
                <MobileTabBar
                  activeTab={activeTab}
                  onTabChange={setActiveTab}
                  isTeacher={isTeacherRole}
                  waitingCount={waiting.length}
                />
              )}

              <div
                style={{
                  display: "flex",
                  justifyContent: "center",
                  alignItems: "center",
                  gap: 10,
                  flexWrap: "wrap",
                  padding: "12px 0",
                  background: "var(--bg-secondary)",
                }}
              >
                <RtkMicToggle meeting={meeting} size="md" />
                <RtkCameraToggle meeting={meeting} size="md" />
                <RtkScreenShareToggle meeting={meeting} size="md" />
                <MeetingAudioRecordControl visible={isTeacherRole} />
                <ButtonGroup
                  variant="toolbar"
                  items={[
                    {
                      id: "settings",
                      label: t("video.settings"),
                      icon: <SettingsIcon size={16} />,
                      onClick: () => setSettingsOpen(true),
                    },
                    {
                      id: "leave",
                      label: t("video.leave"),
                      icon: <LogOut size={16} />,
                      tone: "danger",
                      onClick: async () => {
                        meeting.leaveRoom();
                        onLeave();
                      },
                    },
                  ]}
                />
              </div>
            </div>

            {/* Desktop sidebar — not rendered on mobile */}
            {!isMobile && (
              <Sidebar
                participants={sidebarParticipants}
                onClose={() => setSidebarOpen(false)}
                activeTab={activeTab}
                onTabChange={setActiveTab}
                isOpen={sidebarOpen}
              />
            )}
          </div>

          <RtkDialog open={settingsOpen} onRtkDialogClose={() => setSettingsOpen(false)}>
            <RtkSettings meeting={meeting} />
          </RtkDialog>
          {hasAudioOutput ? <RtkParticipantsAudio meeting={meeting} /> : null}
        </div>
      </MeetingAudioProvider>
    </ChatProvider>
  );
}

export default function VideoRoom(props: VideoRoomProps) {
  const {
    token,
    meetingId,
    onRoomStateChange,
    participantName,
    role,
    groupId,
    participantToken,
    startMediaOnLoad = false,
    mobileMode = false,
    onLeave,
  } = props;
  const [meeting, initMeeting] = useRealtimeKitClient();
  const [hasAudioOutput, setHasAudioOutput] = useState(true);
  const [initError, setInitError] = useState<string | null>(null);
  const [retryKey, setRetryKey] = useState(0);
  const { t } = useTranslation();
  const roomStateNotifiedRef = useRef(false);
  const autoStartAppliedRef = useRef(false);

  useEffect(() => {
    if (!meeting) {
      let cancelled = false;
      const run = async () => {
        const initialMediaDefaults = {
          audio: false,
          video: false,
        };

        try {
          console.log("[RTK][VideoRoom] initMeeting start", {
            meetingId,
            tokenLength: token?.length ?? 0,
            defaults: initialMediaDefaults,
          });
          await initMeeting({
            authToken: token,
            defaults: initialMediaDefaults,
          });
          console.log("[RTK][VideoRoom] initMeeting success", {
            defaults: initialMediaDefaults,
          });
        } catch (error) {
          if (cancelled) return;
          if (isMissingAudioOutputError(error)) {
            setHasAudioOutput(false);
            console.log("[RTK][VideoRoom] no audio output device, retrying without audio output");
            await initMeeting({
              authToken: token,
              defaults: {
                audio: false,
                video: false,
              },
            }).catch((retryError) => {
              if (cancelled) return;
              console.error("RealtimeKit retry init failed:", retryError);
              setInitError(getErrorMessage(retryError));
            });
            console.log("[RTK][VideoRoom] initMeeting retry completed");
            return;
          }

          console.error("RealtimeKit init failed:", error);
          setInitError(getErrorMessage(error));
        }
      };
      // This effect performs external meeting initialization and may update state from async results.
      // eslint-disable-next-line react-you-might-not-need-an-effect/no-derived-state
      run();
      return () => {
        cancelled = true;
      };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [retryKey]);

  useEffect(() => {
    if (!meeting) return;

    const enableLocalMedia = async () => {
      if (!startMediaOnLoad || autoStartAppliedRef.current) return;
      autoStartAppliedRef.current = true;

      const enableVideo = async () => {
        try {
          await meeting.self.enableVideo();
        } catch (error) {
          console.error("[RTK][VideoRoom] enableVideo failed", error);
        }
      };

      const enableAudio = async () => {
        try {
          await meeting.self.enableAudio();
        } catch (error) {
          console.error("[RTK][VideoRoom] enableAudio failed", error);
        }
      };

      void enableVideo();
      void enableAudio();
    };

    console.log("[RTK][VideoRoom] meeting instance ready", {
      selfId: meeting.self.id,
      roomJoined: meeting.self.roomJoined,
      roomState: meeting.self.roomState,
    });

    const onRoomJoined = () => {
      console.log("[RTK][VideoRoom] event: roomJoined", {
        roomState: meeting.self.roomState,
        roomJoined: meeting.self.roomJoined,
      });
      void enableLocalMedia();
    };

    const onWaitlisted = () => {
      console.log("[RTK][VideoRoom] event: waitlisted", {
        roomState: meeting.self.roomState,
      });
      if (!roomStateNotifiedRef.current) {
        roomStateNotifiedRef.current = true;
        onRoomStateChange("waitlisted");
      }
    };

    const onRoomLeft = (payload: unknown) => {
      console.log("[RTK][VideoRoom] event: roomLeft", payload);
      if (!roomStateNotifiedRef.current) {
        roomStateNotifiedRef.current = true;
        onRoomStateChange(String(meeting.self.roomState || "left"));
      }
    };

    const onMediaPermissionUpdate = (payload: unknown) => {
      console.log("[RTK][VideoRoom] event: mediaPermissionUpdate", payload);
    };

    const onSocketConnectionUpdate = (payload: unknown) => {
      console.log("[RTK][VideoRoom] event: socketConnectionUpdate", payload);
    };

    meeting.self.addListener("roomJoined", onRoomJoined);
    meeting.self.addListener("waitlisted", onWaitlisted);
    meeting.self.addListener("roomLeft", onRoomLeft);
    meeting.self.addListener("mediaPermissionUpdate", onMediaPermissionUpdate);
    meeting.meta.addListener("socketConnectionUpdate", onSocketConnectionUpdate);

    if (!meeting.self.roomJoined) {
      console.log("[RTK][VideoRoom] calling meeting.joinRoom()");
      meeting.joinRoom();
    } else {
      console.log("[RTK][VideoRoom] joinRoom skipped because already joined");
      void enableLocalMedia();
    }

    return () => {
      meeting.self.removeListener("roomJoined", onRoomJoined);
      meeting.self.removeListener("waitlisted", onWaitlisted);
      meeting.self.removeListener("roomLeft", onRoomLeft);
      meeting.self.removeListener("mediaPermissionUpdate", onMediaPermissionUpdate);
      meeting.meta.removeListener("socketConnectionUpdate", onSocketConnectionUpdate);
    };
  }, [meeting, onRoomStateChange, startMediaOnLoad]);

  return (
    <RealtimeKitProvider
      value={meeting}
      fallback={
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            minHeight: "100vh",
            background: "var(--bg-primary)",
          }}
        >
          <AppHeader mode="meet" />
          <div
            style={{
              flex: 1,
              display: "flex",
              flexDirection: "column",
              justifyContent: "center",
              alignItems: "center",
              gap: 12,
              color: "var(--text-secondary)",
            }}
          >
            {initError ? (
              <>
                <span style={{ color: "var(--error, #e53935)" }}>{initError}</span>
                <ButtonGroup
                  variant="toolbar"
                  items={[
                    {
                      id: "retry",
                      label: "Retry",
                      tone: "primary",
                      onClick: () => {
                        setInitError(null);
                        setRetryKey((k) => k + 1);
                      },
                    },
                  ]}
                />
              </>
            ) : (
              t("video.connecting")
            )}
          </div>
        </div>
      }
    >
      <RoomContent
        meetingId={meetingId}
        participantName={participantName}
        role={role}
        groupId={groupId}
        participantToken={participantToken}
        onLeave={onLeave}
        hasAudioOutput={hasAudioOutput}
        mobileMode={mobileMode}
      />
    </RealtimeKitProvider>
  );
}
