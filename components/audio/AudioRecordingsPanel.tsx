"use client";

import { AlertCircle, Download, Loader2, Mic, Play, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import ConfirmDialog from "@/components/ConfirmDialog";
import { useToast } from "@/components/Toast";
import { Badge } from "@/components/ui/badge";
import { ButtonGroup, type ButtonGroupItem } from "@/components/ui/button-group";
import { EmptyState } from "@/components/ui/empty-state";
import { EntityListRow } from "@/components/ui/entity-list-row";
import { IconButton } from "@/components/ui/icon-button";
import { LoadingIndicator } from "@/components/ui/loading-state";
import { useTranslation } from "@/hooks/useTranslation";
import { audioApi } from "@/lib/api-client";
import { useAudioStore } from "@/stores/audio-store";
import type { AudioListItem } from "@/types/audio";

interface AudioRecordingsPanelProps {
  groupId: string;
  /** Admin or this group's teacher — matches the backend's requireGroupTeacher gate on DELETE. */
  isPrivileged: boolean;
}

// Only in-progress/terminal states get a badge; a plain "ready" clip needs no label.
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
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatDuration(seconds: number | null): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return "—";
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${m}:${ss}`;
}

// Recordings are WebM/Opus by deliberate decision (ticket13_14_audio_recorder_plan.md)
// — Safari/WKWebView (iOS) can't decode that container. Detected once via
// canPlayType and cached at module scope (it never changes mid-session).
// `useSyncExternalStore` mirrors hooks/useIsMobile.ts's pattern for reading a
// client-only value without a hydration-mismatch flash: the server snapshot
// (assume playable) matches what SSR renders, then React resyncs to the real
// client value before paint — no visible flash of a play button on iOS.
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

export function AudioRecordingsPanel({ groupId, isPrivileged }: AudioRecordingsPanelProps) {
  const { t } = useTranslation();
  const toast = useToast();
  const { recordings, isLoading, error, fetchAudio, remove } = useAudioStore();
  const isWebmOpusPlayable = useWebmOpusPlayable();
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [playingUrl, setPlayingUrl] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<{
    id: string;
    kind: "play" | "download";
  } | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  // Guards the one-shot "refetch a fresh URL and retry" on playback error —
  // at most one retry per playingId, never a retry loop.
  const playErrorRetriedRef = useRef<string | null>(null);

  useEffect(() => {
    fetchAudio(groupId);
    setPlayingId(null);
    setPlayingUrl(null);
  }, [fetchAudio, groupId]);

  // Keep the "processing" rows fresh without a manual refresh: refetch when
  // the tab regains focus/visibility. Guarded against duplicate firing (focus
  // + visibilitychange often fire together) with a minimum interval.
  useEffect(() => {
    let lastFetchAt = Date.now();
    const REFRESH_MIN_INTERVAL_MS = 5000;
    const maybeRefetch = () => {
      if (document.visibilityState !== "visible") return;
      const now = Date.now();
      if (now - lastFetchAt < REFRESH_MIN_INTERVAL_MS) return;
      lastFetchAt = now;
      fetchAudio(groupId);
    };
    window.addEventListener("focus", maybeRefetch);
    document.addEventListener("visibilitychange", maybeRefetch);
    return () => {
      window.removeEventListener("focus", maybeRefetch);
      document.removeEventListener("visibilitychange", maybeRefetch);
    };
  }, [fetchAudio, groupId]);

  const handlePlayError = useCallback(async () => {
    if (!playingId) return;
    if (playErrorRetriedRef.current === playingId) {
      // Already retried once for this clip — give up.
      toast.error(t("audio.playFailed"));
      setPlayingId(null);
      setPlayingUrl(null);
      playErrorRetriedRef.current = null;
      return;
    }
    playErrorRetriedRef.current = playingId;
    try {
      const { url } = await audioApi.getUrl(playingId);
      setPlayingUrl(url);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("audio.playFailed"));
      setPlayingId(null);
      setPlayingUrl(null);
    }
  }, [playingId, toast, t]);

  const handlePlay = async (rec: AudioListItem) => {
    setPendingAction({ id: rec.id, kind: "play" });
    try {
      const { url } = await audioApi.getUrl(rec.id);
      playErrorRetriedRef.current = null;
      setPlayingId(rec.id);
      setPlayingUrl(url);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("audio.playFailed"));
    } finally {
      setPendingAction(null);
    }
  };

  const handleDownload = async (rec: AudioListItem) => {
    setPendingAction({ id: rec.id, kind: "download" });
    try {
      const { url } = await audioApi.getUrl(rec.id, true);
      const link = document.createElement("a");
      link.href = url;
      link.rel = "noopener";
      document.body.appendChild(link);
      link.click();
      link.remove();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("audio.downloadFailed"));
    } finally {
      setPendingAction(null);
    }
  };

  const handleDelete = async () => {
    const id = deleteConfirmId;
    setDeleteConfirmId(null);
    if (!id) return;
    try {
      await remove(id);
      toast.success(t("audio.deleteSuccess"));
      if (playingId === id) {
        setPlayingId(null);
        setPlayingUrl(null);
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("audio.delete.failed"));
    }
  };

  if (isLoading) {
    return <LoadingIndicator message={t("audio.loadingMessage")} size={20} minHeight={80} />;
  }

  if (error) {
    return (
      <div style={{ padding: "16px 12px" }}>
        <EmptyState
          icon={<AlertCircle size={32} />}
          title={t("audio.loadFailed")}
          subtitle={error}
        />
        <ButtonGroup
          variant="toolbar"
          size="sm"
          className="justify-center"
          items={[
            {
              id: "retry",
              label: t("audio.retry"),
              onClick: () => fetchAudio(groupId),
            },
          ]}
        />
      </div>
    );
  }

  if (recordings.length === 0) {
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

  const deleteTarget = recordings.find((r) => r.id === deleteConfirmId) ?? null;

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
              src={"data:text/vtt,WEBVTT"}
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
        {recordings.map((rec) => {
          const isReady = rec.status === "ready";
          const isPendingPlay = pendingAction?.id === rec.id && pendingAction.kind === "play";
          const isPendingDownload =
            pendingAction?.id === rec.id && pendingAction.kind === "download";

          const leadingIcon =
            isReady && isWebmOpusPlayable ? (
              <IconButton
                variant="circle"
                size="md"
                onClick={() => handlePlay(rec)}
                disabled={isPendingPlay}
                title={t("audio.playTitle")}
                style={{
                  width: 28,
                  height: 28,
                  background: "var(--accent-purple)",
                  color: "#fff",
                }}
              >
                {isPendingPlay ? (
                  <Loader2 size={12} className="animate-spin" />
                ) : (
                  <Play size={12} fill="#fff" />
                )}
              </IconButton>
            ) : isReady ? (
              // Playback unsupported in this browser (iOS) — a static, non-
              // interactive icon in place of the play button. Download stays
              // available in the actions column below.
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
            ) : rec.status === "failed" ? (
              <div
                style={{
                  width: 28,
                  height: 28,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  color: "var(--accent-red)",
                }}
                title={rec.failureReason ?? t("audio.status.failed")}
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

          const startedByLabel = rec.startedByName
            ? t("audio.startedBy", { name: rec.startedByName })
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
                {rec.name}
              </span>
              {!isReady && (
                <Badge
                  label={t(`audio.status.${rec.status}`)}
                  color={STATUS_COLORS[rec.status] ?? "var(--accent-gray)"}
                />
              )}
              {rec.partial && <Badge label={t("audio.partialLabel")} color="var(--accent-gray)" />}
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
              {rec.meetingName ?? t("audio.unknownMeeting")} &middot; {formatDate(rec.startedAt)}{" "}
              &middot; {formatDuration(rec.durationSec)} &middot; {formatSize(rec.fileSize)}{" "}
              &middot; {startedByLabel}
            </span>
          );

          const actionItems: ButtonGroupItem[] = [];
          if (isReady) {
            actionItems.push({
              id: "download",
              label: t("audio.download"),
              ariaLabel: t("audio.downloadTitle"),
              icon: <Download size={14} />,
              quiet: true,
              loading: isPendingDownload,
              onClick: () => handleDownload(rec),
            });
          }
          if (isPrivileged) {
            actionItems.push({
              id: "delete",
              label: t("audio.delete"),
              ariaLabel: t("audio.deleteTitle"),
              icon: <Trash2 size={14} />,
              quiet: true,
              tone: "danger",
              onClick: () => setDeleteConfirmId(rec.id),
            });
          }

          return (
            <EntityListRow
              key={rec.id}
              selected={playingId === rec.id}
              icon={leadingIcon}
              title={title}
              subtitle={subtitle}
              actions={
                actionItems.length > 0 ? (
                  <ButtonGroup variant="toolbar" size="sm" items={actionItems} />
                ) : undefined
              }
              style={{ padding: "8px 12px", gap: 8 }}
            />
          );
        })}
      </div>

      <ConfirmDialog
        open={deleteConfirmId != null}
        onCancel={() => setDeleteConfirmId(null)}
        onConfirm={handleDelete}
        title={t("audio.delete.confirmTitle")}
        message={
          deleteTarget
            ? t("audio.delete.confirmMessage", { name: deleteTarget.name })
            : t("audio.delete.confirmTitle")
        }
        confirmLabel={t("audio.delete")}
        variant="danger"
      />
    </div>
  );
}
