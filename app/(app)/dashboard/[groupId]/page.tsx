"use client";

import { Files, Film, Menu, MessageSquare, PanelRightOpen } from "lucide-react";
import dynamic from "next/dynamic";
import { useParams, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { AudioRecordingsPanel } from "@/components/audio/AudioRecordingsPanel";
import { ChatProvider } from "@/components/chat/ChatProvider";
import { MeetChatPanel } from "@/components/chat/MeetChatPanel";
import { DashboardSidebar } from "@/components/dashboard/DashboardSidebar";
import { FileBrowserPanel } from "@/components/files/FileBrowserPanel";
import { MeetingsPanel } from "@/components/meetings/MeetingsPanel";
import { ResizableSidebar } from "@/components/ResizableSidebar";
import { MeetingRecordingsPanel } from "@/components/recordings/MeetingRecordingsPanel";
import { TranslationsPanel } from "@/components/translations/TranslationsPanel";
import { IconButton } from "@/components/ui/icon-button";
import { LoadingIndicator } from "@/components/ui/loading-state";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useTranslation } from "@/hooks/useTranslation";
import { useRouter } from "@/i18n/navigation";
import { filesApi, foldersApi, groupsApi } from "@/lib/api-client";
import { useSession } from "@/lib/auth-client";
import { buildDashboardUrl, normalizeDashboardTab } from "@/lib/dashboard-url";
import { listGroupsCached } from "@/lib/groups-cache";
import { logger } from "@/lib/logger";
import { useFileManagerStore } from "@/stores/file-manager-store";
import type { FolderDoc } from "@/types/files";
import type { Group } from "@/types/group";

type MeetingSidebarTab = "chat" | "files" | "recordings";

// The calendar panel (month-grid rendering, rrule expansion, event forms, etc.)
// is a sizeable bundle — only load it when the calendar tab is actually
// visited, not on every dashboard page load.
const CalendarPanel = dynamic(
  () => import("@/components/calendar/CalendarPanel").then((mod) => mod.CalendarPanel),
  {
    ssr: false,
    loading: () => <LoadingIndicator minHeight={400} containerStyle={{ flex: 1 }} />,
  },
);

export default function DashboardGroupPage() {
  const router = useRouter();
  const params = useParams<{ groupId: string }>();
  const searchParams = useSearchParams();
  const { data: session, isPending } = useSession();
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const hasSeeded = useRef(false);
  const [ancestors, setAncestors] = useState<FolderDoc[]>([]);
  const [chatSidebarOpen, setChatSidebarOpen] = useState(true);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [meetingSidebarTab, setMeetingSidebarTab] = useState<MeetingSidebarTab>("chat");
  const {
    fetchContents,
    setCurrentGroupId,
    setCurrentFolderId,
    files,
    folders,
    hasFetched,
    isLoading: filesLoading,
    currentGroupId,
    currentFolderId,
  } = useFileManagerStore();

  const groupId = params.groupId;
  const rawTab = searchParams.get("tab");
  const activeTab = normalizeDashboardTab(rawTab);
  const folderId = searchParams.get("folderId") || null;
  const selectedMeetingId = searchParams.get("meetingId") || null;

  const user = session?.user;
  const isAdmin = user?.role === "admin";
  const [isDefaultGroup, setIsDefaultGroup] = useState(false);
  // The viewer's own membership role IN THIS GROUP (from GET /api/groups/[id]),
  // distinct from the global `user.role`. The backend (requireGroupTeacher)
  // gates writes on per-group membership role, not the global role, so the UI
  // must match: a global teacher who is only a 'student' member of this group
  // must not see privileged controls, and a global student who is this
  // group's 'teacher' must see them.
  const [myRole, setMyRole] = useState<"teacher" | "student" | null>(null);
  const [manageableGroups, setManageableGroups] = useState<Group[]>([]);
  // The default ("Welcome") onboarding group is read-only for everyone except
  // admins. For normal groups, admins and this group's own teachers keep
  // their privileges.
  const isPrivileged = isDefaultGroup ? isAdmin : isAdmin || myRole === "teacher";
  // Any member may upload to a normal group; only admins may upload to the default group.
  const canUpload = isDefaultGroup ? isAdmin : true;

  // Redirect unauthenticated users
  useEffect(() => {
    if (!isPending && !session) {
      router.push("/login");
    }
  }, [isPending, session, router]);

  // Legacy `?tab=` values (e.g. the pre-rename `files`) normalize to their
  // current name for rendering, but the address bar should show the new name
  // too — replace the URL in place, preserving every other query param.
  useEffect(() => {
    if (!rawTab || rawTab === activeTab) return;
    const next = new URLSearchParams(searchParams.toString());
    next.set("tab", activeTab);
    const query = next.toString();
    router.replace(`/dashboard/${groupId}${query ? `?${query}` : ""}`);
  }, [rawTab, activeTab, groupId, router, searchParams]);

  // Determine whether this is the read-only default group, and the viewer's
  // own per-group role (drives isPrivileged above — see its comment).
  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    groupsApi
      .get(groupId)
      .then((g) => {
        if (cancelled) return;
        setIsDefaultGroup(Boolean(g.isDefault));
        setMyRole(g.myRole ?? null);
      })
      .catch(() => {
        if (!cancelled) {
          setIsDefaultGroup(false);
          setMyRole(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [groupId, user]);

  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    listGroupsCached()
      .then((groups) => {
        if (cancelled) return;
        setManageableGroups(
          groups.filter((item) => isAdmin || (item.myRole === "teacher" && !item.isDefault)),
        );
      })
      .catch(() => {
        if (!cancelled) setManageableGroups([]);
      });
    return () => {
      cancelled = true;
    };
  }, [isAdmin, user]);

  // Sync groupId to store. While a meeting is selected its sidebar panel owns the
  // (single-context) file store, so skip group sync until the meeting is deselected.
  useEffect(() => {
    if (selectedMeetingId) return;
    setCurrentGroupId(groupId);
  }, [groupId, setCurrentGroupId, selectedMeetingId]);

  // Fetch ancestors when folderId changes.
  useEffect(() => {
    if (!user) return;

    if (!folderId) {
      setAncestors([]);
      return;
    }

    let cancelled = false;
    foldersApi
      .getAncestors(folderId)
      .then((result) => {
        if (!cancelled) setAncestors(result);
      })
      .catch(() => {
        if (!cancelled) setAncestors([]);
      });
    return () => {
      cancelled = true;
    };
  }, [folderId, user]);

  // Sync folderId to store and fetch contents (group context only — the meeting
  // sidebar's file panel manages the store while a meeting is selected).
  useEffect(() => {
    if (!user || selectedMeetingId) return;
    setCurrentFolderId(folderId);
    fetchContents(folderId);
  }, [folderId, user, setCurrentFolderId, fetchContents, selectedMeetingId]);

  // Seed files for teacher/admin on first visit (group context only). Only
  // fires when the group's root listing has loaded and turned out empty, so
  // the common case (group already has content) costs no extra request.
  useEffect(() => {
    if (!user || !isPrivileged || hasSeeded.current || selectedMeetingId) return;
    if (folderId !== null) return; // only seed from the root view
    if (currentGroupId !== groupId || currentFolderId !== null) return;
    if (!hasFetched || filesLoading) return;
    hasSeeded.current = true;
    if (files.length > 0 || folders.length > 0) return;

    filesApi
      .seed(groupId)
      .then((result) => {
        if (result.message !== "Already seeded") fetchContents(null);
      })
      .catch((error) => {
        logger.warn("[dashboard] file seeding failed", error);
      });
  }, [
    user,
    isPrivileged,
    groupId,
    fetchContents,
    folderId,
    selectedMeetingId,
    currentGroupId,
    currentFolderId,
    hasFetched,
    filesLoading,
    files,
    folders,
  ]);

  const handleSelectMeeting = useCallback(
    (meetingId: string | null) => {
      router.push(
        buildDashboardUrl(groupId, {
          tab: "meetings",
          meetingId,
        }),
      );
    },
    [router, groupId],
  );

  if (isPending) {
    return (
      <LoadingIndicator
        message={t("dashboard.loading")}
        minHeight="100%"
        containerStyle={{ flex: 1 }}
      />
    );
  }

  if (!session) return null;

  return (
    <div style={{ display: "flex", flex: 1, overflow: "hidden", background: "var(--bg-primary)" }}>
      <DashboardSidebar
        meetingsFolderName={null}
        groupId={groupId}
        activeTab={activeTab}
        isMobile={isMobile}
        isOpen={mobileSidebarOpen}
        onClose={() => setMobileSidebarOpen(false)}
      />
      <main
        style={{
          flex: 1,
          overflow: "hidden",
          display: "flex",
          flexDirection: "column",
          minWidth: 0,
        }}
      >
        {isMobile && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              padding: "8px 12px",
              borderBottom: "1px solid var(--border-subtle)",
              background: "var(--bg-secondary)",
              flexShrink: 0,
            }}
          >
            <IconButton
              aria-label={t("dashboard.openMenu")}
              onClick={() => setMobileSidebarOpen(true)}
              size="md"
              variant="square"
            >
              <Menu size={20} />
            </IconButton>
            <span style={{ fontWeight: 600, fontSize: "0.95rem" }}>
              {activeTab === "meetings"
                ? t("common.navigation.meetings")
                : activeTab === "calendar"
                  ? t("calendar.navLabel")
                  : activeTab === "audio"
                    ? t("common.navigation.audio")
                    : activeTab === "translations"
                      ? t("common.navigation.translations")
                      : t("common.navigation.repertoires")}
            </span>
          </div>
        )}
        {activeTab === "translations" ? (
          <div style={{ flex: 1, overflow: "hidden", display: "flex", flexDirection: "column" }}>
            <TranslationsPanel />
          </div>
        ) : activeTab === "calendar" ? (
          <div style={{ flex: 1, overflow: "auto", padding: isMobile ? 12 : 24 }}>
            <div style={{ maxWidth: 1200, margin: "0 auto" }}>
              <CalendarPanel groupId={groupId} manageableGroups={manageableGroups} />
            </div>
          </div>
        ) : activeTab === "audio" ? (
          <div style={{ flex: 1, overflow: "auto", padding: isMobile ? 12 : 24 }}>
            <div style={{ maxWidth: 1200, margin: "0 auto" }}>
              <AudioRecordingsPanel groupId={groupId} isPrivileged={isPrivileged} />
            </div>
          </div>
        ) : activeTab === "meetings" ? (
          <div style={{ display: "flex", flex: 1, overflow: "hidden", minWidth: 0 }}>
            {/* On mobile, selecting a meeting drills into a full-width chat panel,
                so hide the list while it's open instead of squeezing both side by side. */}
            <div
              style={{
                flex: 1,
                overflow: "auto",
                padding: isMobile ? 12 : 24,
                minWidth: 0,
                display: isMobile && selectedMeetingId && chatSidebarOpen ? "none" : "block",
              }}
            >
              <div style={{ maxWidth: 1200, margin: "0 auto" }}>
                <MeetingsPanel
                  groupId={groupId}
                  selectedMeetingId={selectedMeetingId ?? undefined}
                  onSelectMeeting={handleSelectMeeting}
                  isPrivileged={isPrivileged}
                  headerExtra={
                    selectedMeetingId && !chatSidebarOpen ? (
                      <IconButton
                        aria-label={t("dashboard.openChatSidebar")}
                        onClick={() => setChatSidebarOpen(true)}
                        size="md"
                        title={t("dashboard.openChatSidebar")}
                        variant="square"
                      >
                        <PanelRightOpen size={16} />
                      </IconButton>
                    ) : undefined
                  }
                />
              </div>
            </div>
            {selectedMeetingId && chatSidebarOpen && (
              // ChatProvider wraps the whole sidebar (not just the chat tab) so the
              // chat WebSocket + history load in the background as soon as a meeting
              // is selected, regardless of which tab is active.
              <ChatProvider key={`meeting-chat-${selectedMeetingId}`} meetingId={selectedMeetingId}>
                <ResizableSidebar
                  tabs={[
                    {
                      id: "chat",
                      label: t("dashboard.meetingChat"),
                      icon: <MessageSquare size={14} />,
                    },
                    { id: "files", label: t("sidebar.files"), icon: <Files size={14} /> },
                    ...(isPrivileged
                      ? [
                          {
                            id: "recordings",
                            label: t("sidebar.recordings"),
                            icon: <Film size={14} />,
                          },
                        ]
                      : []),
                  ]}
                  activeTab={meetingSidebarTab}
                  onTabChange={(tab) => setMeetingSidebarTab(tab as MeetingSidebarTab)}
                  onClose={() => setChatSidebarOpen(false)}
                  storageKey="dashboard-meeting-sidebar-width"
                >
                  {/* Chat — kept mounted (hidden when inactive) so history is ready instantly. */}
                  <div
                    style={{
                      display: meetingSidebarTab === "chat" ? "flex" : "none",
                      flex: 1,
                      minHeight: 0,
                    }}
                  >
                    <MeetChatPanel />
                  </div>
                  {/* Files — mounted from meeting selection (hidden when inactive) so the
                      list fetches in the background and the tab opens instantly. */}
                  <div
                    style={{
                      display: meetingSidebarTab === "files" ? "block" : "none",
                      flex: 1,
                      overflow: "auto",
                      height: "100%",
                    }}
                  >
                    <FileBrowserPanel
                      key={`meeting-files-${selectedMeetingId}`}
                      meetingId={selectedMeetingId}
                      groupId={groupId}
                      allowManage={isPrivileged}
                      allowUpload={canUpload}
                      showCreateFolderButton={isPrivileged}
                      compact
                      ancestors={[]}
                    />
                  </div>
                  {/* Recordings — mounted from meeting selection (hidden when inactive) so they
                      fetch in the background and the tab opens instantly. */}
                  {isPrivileged && (
                    <div
                      style={{
                        display: meetingSidebarTab === "recordings" ? "block" : "none",
                        flex: 1,
                        overflow: "auto",
                        height: "100%",
                      }}
                    >
                      <MeetingRecordingsPanel
                        key={`meeting-recordings-${selectedMeetingId}`}
                        meetingId={selectedMeetingId}
                        groupId={groupId}
                        active={meetingSidebarTab === "recordings"}
                      />
                    </div>
                  )}
                </ResizableSidebar>
              </ChatProvider>
            )}
          </div>
        ) : (
          <div style={{ flex: 1, overflow: "auto", padding: isMobile ? 12 : 24 }}>
            <div style={{ maxWidth: 1200, margin: "0 auto" }}>
              <FileBrowserPanel
                allowManage={isPrivileged}
                allowUpload={canUpload}
                showCreateFolderButton={isPrivileged}
                groupId={groupId}
                folderId={folderId}
                ancestors={ancestors}
              />
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
