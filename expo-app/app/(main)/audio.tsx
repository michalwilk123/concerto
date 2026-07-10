import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Platform,
  RefreshControl,
  StyleSheet,
  View,
} from "react-native";
import { setAudioModeAsync, useAudioPlayer, useAudioPlayerStatus } from "expo-audio";
import { File as ExpoFile, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { Typography } from "@/components/ui/Typography";
import { colors, spacing } from "@/constants/theme";
import { audioApi, resolveApiUrl } from "@/lib/api";
import type { AudioRecording } from "@/lib/types";
import { useGroupsStore } from "@/stores/groups-store";

const IS_IOS = Platform.OS === "ios";

// iOS's AVPlayer cannot decode the WebM/Opus container recordings are stored
// in (deliberate product decision — see ticket13_14_audio_recorder_plan.md).
// Android plays them fine, so only iOS loses the play control.
const IOS_HINT = "Playback not supported on iOS — download to play in another app.";

const STATUS_BADGE: Partial<
  Record<AudioRecording["status"], { label: string; tone: "red" | "orange" }>
> = {
  recording: { label: "Recording", tone: "red" },
  processing: { label: "Processing", tone: "orange" },
  failed: { label: "Failed", tone: "red" },
};

function formatDuration(sec: number | null): string {
  if (sec == null || !Number.isFinite(sec)) return "--:--";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

function formatFileSize(bytes: number | null): string {
  if (bytes == null) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Minimal inline player, mounted only for the one row currently playing so
 * unmounting it (switching to another row) stops/releases playback — same
 * expo-audio API as components/AudioPreviewComponent.tsx, but compact enough
 * to sit inside a list row instead of a full-screen modal, and with no auth
 * headers (the uri is a presigned R2 URL, already access-controlled by its
 * signature).
 */
function RowPlayer({ uri }: { uri: string }) {
  const player = useAudioPlayer({ uri });
  const status = useAudioPlayerStatus(player);
  const autoPlayed = useRef(false);

  useEffect(() => {
    // Allow playback even when the device is on silent (iOS) — unreachable
    // today since iOS never mounts this, but harmless and future-proof.
    void setAudioModeAsync({ playsInSilentMode: true });
  }, []);

  useEffect(() => {
    if (status.isLoaded && !autoPlayed.current) {
      autoPlayed.current = true;
      player.play();
    }
  }, [status.isLoaded, player]);

  const progress = status.duration > 0 ? Math.min(status.currentTime / status.duration, 1) : 0;

  const togglePlay = () => {
    if (status.playing) {
      player.pause();
      return;
    }
    if (status.didJustFinish || status.currentTime >= status.duration) {
      player.seekTo(0);
    }
    player.play();
  };

  return (
    <View style={styles.player}>
      <Button
        title={status.playing ? "Pause" : "Play"}
        iconStart={status.playing ? "❚❚" : "▶"}
        size="sm"
        variant="secondary"
        onPress={togglePlay}
        disabled={!status.isLoaded}
      />
      <View style={styles.playerTrack}>
        <View style={[styles.playerTrackFill, { width: `${progress * 100}%` }]} />
      </View>
      <Typography variant="caption" tone="tertiary">
        {formatDuration(status.currentTime)} / {formatDuration(status.duration)}
      </Typography>
    </View>
  );
}

export default function AudioScreen() {
  const selectedGroupId = useGroupsStore((s) => s.selectedGroupId);

  const [recordings, setRecordings] = useState<AudioRecording[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [activeId, setActiveId] = useState<string | null>(null);
  const [activeUrl, setActiveUrl] = useState<string | null>(null);
  const [urlLoadingId, setUrlLoadingId] = useState<string | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);

  // Stale-response guard, same pattern as app/(main)/calendar.tsx: only the
  // most recently issued request is allowed to apply its result.
  const requestIdRef = useRef(0);

  const load = useCallback(
    async (opts?: { refresh?: boolean }) => {
      if (!selectedGroupId) return;
      const requestId = ++requestIdRef.current;
      if (opts?.refresh) setIsRefreshing(true);
      else setIsLoading(true);
      setError(null);
      try {
        const data = await audioApi.list(selectedGroupId);
        if (requestId !== requestIdRef.current) return;
        const sorted = [...data].sort(
          (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
        );
        setRecordings(sorted);
      } catch (e: any) {
        if (requestId !== requestIdRef.current) return;
        setError(e.message ?? "Failed to load recordings");
      } finally {
        if (requestId === requestIdRef.current) {
          if (opts?.refresh) setIsRefreshing(false);
          else setIsLoading(false);
        }
      }
    },
    [selectedGroupId],
  );

  useEffect(() => {
    setActiveId(null);
    setActiveUrl(null);
    void load();
  }, [load]);

  const handlePlay = useCallback(
    async (recording: AudioRecording) => {
      if (activeId === recording.id) return;
      setUrlLoadingId(recording.id);
      try {
        const { url } = await audioApi.getUrl(recording.id);
        setActiveId(recording.id);
        setActiveUrl(resolveApiUrl(url));
      } catch (e: any) {
        Alert.alert("Error", e.message || "Could not load recording");
      } finally {
        setUrlLoadingId(null);
      }
    },
    [activeId],
  );

  const handleDownload = useCallback(async (recording: AudioRecording) => {
    setDownloadingId(recording.id);
    try {
      const { url } = await audioApi.getUrl(recording.id, true);
      const downloaded = await ExpoFile.downloadFileAsync(resolveApiUrl(url), Paths.cache, {
        idempotent: true,
      });
      await Sharing.shareAsync(downloaded.uri, {
        mimeType: "audio/webm",
        dialogTitle: recording.name,
      });
    } catch (e: any) {
      Alert.alert("Error", e.message || "Could not download recording");
    } finally {
      setDownloadingId(null);
    }
  }, []);

  if (!selectedGroupId) {
    return (
      <View style={styles.empty}>
        <Typography variant="titleMd" tone="secondary">
          No group selected
        </Typography>
        <Typography variant="body" tone="tertiary" style={styles.emptySub}>
          Open the sidebar to select a group
        </Typography>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      {error && (
        <View style={styles.errorBar}>
          <Typography variant="bodySm" tone="danger" style={styles.errorText}>
            {error}
          </Typography>
          <Button title="Retry" onPress={() => void load()} variant="ghost" size="sm" />
        </View>
      )}

      <FlatList
        data={recordings}
        keyExtractor={(item) => item.id}
        renderItem={({ item }) => {
          const statusBadge = STATUS_BADGE[item.status];
          const isPartial = item.status === "ready" && item.partial;
          const isReady = item.status === "ready";
          const isActive = activeId === item.id;

          return (
            <Card padding="md" style={styles.row}>
              <View style={styles.rowHeader}>
                <Typography
                  variant="body"
                  weight="semibold"
                  numberOfLines={1}
                  style={styles.rowName}
                >
                  {item.name}
                </Typography>
                <View style={styles.badges}>
                  {statusBadge && <Badge label={statusBadge.label} tone={statusBadge.tone} />}
                  {isPartial && <Badge label="Partial" tone="orange" />}
                </View>
              </View>

              <Typography variant="caption" tone="secondary" numberOfLines={1}>
                {item.meetingName}
              </Typography>

              <Typography variant="caption" tone="tertiary" numberOfLines={1} style={styles.meta}>
                {new Date(item.startedAt).toLocaleString()}
                {"  ·  "}
                {formatDuration(item.durationSec)}
                {"  ·  "}
                {formatFileSize(item.fileSize)}
              </Typography>

              <Typography variant="caption" tone="tertiary" numberOfLines={1}>
                Started by {item.startedByName ?? "Unknown"}
              </Typography>

              {isReady && (
                <View style={styles.actions}>
                  {!IS_IOS && isActive && activeUrl ? (
                    <RowPlayer uri={activeUrl} />
                  ) : (
                    <>
                      {!IS_IOS && (
                        <Button
                          title="Play"
                          iconStart="▶"
                          size="sm"
                          variant="secondary"
                          onPress={() => handlePlay(item)}
                          loading={urlLoadingId === item.id}
                        />
                      )}
                      <Button
                        title="Download"
                        size="sm"
                        variant="ghost"
                        onPress={() => handleDownload(item)}
                        loading={downloadingId === item.id}
                      />
                    </>
                  )}
                  {IS_IOS && (
                    <Typography variant="caption" tone="tertiary" style={styles.iosHint}>
                      {IOS_HINT}
                    </Typography>
                  )}
                </View>
              )}
            </Card>
          );
        }}
        contentContainerStyle={recordings.length === 0 ? styles.emptyList : styles.list}
        refreshControl={
          <RefreshControl
            refreshing={isRefreshing}
            onRefresh={() => void load({ refresh: true })}
            tintColor={colors.accentPurple}
          />
        }
        ListEmptyComponent={
          isLoading && !isRefreshing ? (
            <ActivityIndicator color={colors.accentPurple} size="large" style={{ marginTop: 60 }} />
          ) : (
            <View style={styles.empty}>
              <Typography variant="titleMd" tone="secondary">
                No recordings
              </Typography>
              <Typography variant="body" tone="tertiary" style={styles.emptySub}>
                Pull down to refresh
              </Typography>
            </View>
          )
        }
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.bgPrimary,
  },
  list: {
    padding: spacing.lg,
    gap: spacing.sm,
  },
  emptyList: {
    flex: 1,
  },
  errorBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: spacing.sm,
    backgroundColor: "rgba(229, 57, 53, 0.15)",
    padding: spacing.md,
  },
  errorText: {
    flex: 1,
  },

  // Rows
  row: {
    marginBottom: spacing.sm,
  },
  rowHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: spacing.sm,
    marginBottom: 2,
  },
  rowName: {
    flex: 1,
    flexShrink: 1,
  },
  badges: {
    flexDirection: "row",
    gap: spacing.xs,
  },
  meta: {
    marginTop: 2,
    marginBottom: 2,
  },
  actions: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: spacing.sm,
    marginTop: spacing.sm,
  },
  iosHint: {
    flexShrink: 1,
  },

  // Inline player
  player: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    flex: 1,
  },
  playerTrack: {
    flex: 1,
    height: 4,
    borderRadius: 2,
    backgroundColor: "rgba(255,255,255,0.12)",
    overflow: "hidden",
  },
  playerTrackFill: {
    height: "100%",
    backgroundColor: colors.accentPurple,
  },

  // Empty states
  empty: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    backgroundColor: colors.bgPrimary,
  },
  emptySub: {
    marginTop: spacing.xs,
  },
});
