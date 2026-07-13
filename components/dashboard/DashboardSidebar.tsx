"use client";

import {
  Calendar,
  FolderOpen,
  HardDrive,
  Languages,
  Mic,
  Music,
  Smartphone,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import { ThemeScope } from "@/components/ThemeScope";
import { ButtonGroup, type ButtonGroupItem } from "@/components/ui/button-group";
import { IconButton } from "@/components/ui/icon-button";
import { ProgressBar } from "@/components/ui/progress-bar";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tooltip } from "@/components/ui/tooltip";
import { useTranslation } from "@/hooks/useTranslation";
import { useRouter } from "@/i18n/navigation";
import { useSession } from "@/lib/auth-client";
import { buildDashboardUrl, type DashboardTab } from "@/lib/dashboard-url";
import { listGroupsCached } from "@/lib/groups-cache";
import { logger } from "@/lib/logger";
import { useFileManagerStore } from "@/stores/file-manager-store";
import type { Group } from "@/types/group";

interface DashboardSidebarProps {
  meetingsFolderName: string | null;
  groupId: string;
  activeTab?: DashboardTab;
  /** On mobile the sidebar renders as a full-screen overlay toggled by a hamburger. */
  isMobile?: boolean;
  isOpen?: boolean;
  onClose?: () => void;
}

export function DashboardSidebar({
  meetingsFolderName: _meetingsFolderName,
  groupId,
  activeTab,
  isMobile = false,
  isOpen = false,
  onClose,
}: DashboardSidebarProps) {
  const router = useRouter();
  const { data: session } = useSession();
  const isAdmin = session?.user?.role === "admin";
  const { storageUsed, fetchStorage } = useFileManagerStore();
  const [groups, setGroups] = useState<Group[]>([]);
  const { t } = useTranslation();

  // On mobile, navigating away should also dismiss the overlay.
  const navigate = (url: string) => {
    router.push(url);
    if (isMobile) onClose?.();
  };

  useEffect(() => {
    fetchStorage(groupId);
  }, [fetchStorage, groupId]);

  useEffect(() => {
    if (!session) return;
    listGroupsCached()
      .then(setGroups)
      .catch((error) => {
        logger.warn("[dashboard-sidebar] failed to load groups", error);
      });
  }, [session]);

  const activeItem = activeTab || "repertoires";

  const navItems: ButtonGroupItem[] = [
    {
      id: "repertoires",
      label: t("common.navigation.repertoires"),
      tooltip: t("common.navigation.repertoires"),
      icon: <FolderOpen size={18} />,
      onClick: () => navigate(buildDashboardUrl(groupId)),
    },
    {
      id: "meetings",
      label: t("common.navigation.meetings"),
      tooltip: t("common.navigation.meetings"),
      icon: <Music size={18} />,
      onClick: () => navigate(buildDashboardUrl(groupId, { tab: "meetings" })),
    },
    {
      id: "audio",
      label: t("common.navigation.audio"),
      tooltip: t("common.navigation.audio"),
      icon: <Mic size={18} />,
      onClick: () => navigate(buildDashboardUrl(groupId, { tab: "audio" })),
    },
    ...(isAdmin
      ? [
          {
            id: "translations",
            label: t("common.navigation.translations"),
            tooltip: t("common.navigation.translations"),
            icon: <Languages size={18} />,
            onClick: () => navigate(buildDashboardUrl(groupId, { tab: "translations" })),
          },
        ]
      : []),
  ];

  const storageLimit = 1024 * 1024 * 1024; // 1GB
  const usedPercentage = Math.min((storageUsed / storageLimit) * 100, 100);
  const androidApkUrl = process.env.NEXT_PUBLIC_ANDROID_APK_URL;

  const formatSize = (bytes: number): string => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  };

  // On mobile the sidebar is hidden until the hamburger opens it.
  if (isMobile && !isOpen) return null;

  const aside = (
    <ThemeScope appearance="dark" asChild>
      <aside
        className="app-dashboard-sidebar"
        style={{
          width: isMobile ? "100%" : 220,
          flexShrink: 0,
          background: "var(--bg-secondary)",
          borderRight: isMobile ? "none" : "1px solid var(--border-subtle)",
          display: "flex",
          flexDirection: "column",
          padding: "16px 0",
          height: isMobile ? "100%" : undefined,
          overflowY: isMobile ? "auto" : undefined,
        }}
      >
        {isMobile && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "flex-end",
              padding: "0 12px 8px",
            }}
          >
            <Tooltip content={t("dashboard.closeMenu")} side="left">
              <IconButton
                aria-label={t("dashboard.closeMenu")}
                onClick={() => onClose?.()}
                size="md"
                variant="square"
              >
                <X size={18} />
              </IconButton>
            </Tooltip>
          </div>
        )}
        <nav style={{ flex: 1, padding: "0 8px" }}>
          <div>
            {groups.length > 1 && (
              <div style={{ padding: "0 4px", marginBottom: 12 }}>
                <div
                  style={{
                    margin: "0 0 6px 2px",
                    fontSize: "0.68rem",
                    fontWeight: 600,
                    letterSpacing: "0.04em",
                    color: "var(--text-tertiary)",
                    textTransform: "uppercase",
                  }}
                >
                  {t("sidebar.group")}
                </div>
                <Select value={groupId} onValueChange={(v) => navigate(buildDashboardUrl(v))}>
                  <Tooltip content={t("sidebar.group")} side="right">
                    <SelectTrigger
                      variant="compact"
                      className="w-full"
                      aria-label={t("sidebar.group")}
                    >
                      <SelectValue />
                    </SelectTrigger>
                  </Tooltip>
                  <SelectContent>
                    {groups.map((g) => (
                      <SelectItem key={g.id} value={g.id}>
                        {g.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
            <ButtonGroup
              variant="nav"
              orientation="vertical"
              collapse="never"
              activeId={activeItem}
              items={navItems}
            />
          </div>
        </nav>

        <div
          style={{
            padding: "12px 8px",
            borderTop: "1px solid var(--border-subtle)",
          }}
        >
          <ButtonGroup
            variant="nav"
            orientation="vertical"
            collapse="never"
            activeId={activeItem}
            items={[
              {
                id: "calendar",
                label: t("calendar.navLabel"),
                tooltip: t("calendar.navLabel"),
                icon: <Calendar size={18} />,
                onClick: () => navigate(buildDashboardUrl(groupId, { tab: "calendar" })),
              },
            ]}
          />
        </div>

        <div style={{ padding: "0 20px" }}>
          <div
            style={{
              padding: "16px 0",
              borderTop: "1px solid var(--border-subtle)",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
              <HardDrive size={14} style={{ color: "var(--text-tertiary)" }} />
              <span style={{ fontSize: "0.8rem", fontWeight: 500, color: "var(--text-secondary)" }}>
                {t("sidebar.storage")}
              </span>
            </div>
            <ProgressBar value={usedPercentage / 100} color="var(--accent-purple)" height={4} />
            <p style={{ fontSize: "0.7rem", color: "var(--text-tertiary)", marginTop: 4 }}>
              {t("sidebar.storageUsed", {
                used: formatSize(storageUsed),
                limit: formatSize(storageLimit),
              })}
            </p>

            {androidApkUrl && (
              <a
                href={androidApkUrl}
                target="_blank"
                rel="noopener noreferrer"
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  marginTop: 12,
                  padding: "8px 10px",
                  borderRadius: 8,
                  border: "1px solid var(--border-subtle)",
                  color: "var(--text-secondary)",
                  fontSize: "0.75rem",
                  fontWeight: 500,
                  textDecoration: "none",
                  transition: "background 0.15s, border-color 0.15s",
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = "var(--bg-tertiary)";
                  e.currentTarget.style.borderColor = "var(--accent-purple)";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = "transparent";
                  e.currentTarget.style.borderColor = "var(--border-subtle)";
                }}
              >
                <Smartphone size={14} style={{ color: "var(--accent-purple)" }} />
                {t("sidebar.downloadAndroid")}
              </a>
            )}
          </div>
        </div>
      </aside>
    </ThemeScope>
  );

  if (isMobile) {
    return (
      <ThemeScope appearance="dark" asChild>
        <div
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 100,
            display: "flex",
            background: "var(--bg-primary)",
          }}
        >
          {aside}
        </div>
      </ThemeScope>
    );
  }

  return aside;
}
