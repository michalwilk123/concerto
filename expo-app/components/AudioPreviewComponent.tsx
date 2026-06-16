import { useEffect } from "react";
import { View, StyleSheet, Pressable } from "react-native";
import { useAudioPlayer, useAudioPlayerStatus, setAudioModeAsync } from "expo-audio";
import { colors, spacing, radius } from "@/constants/theme";
import { Typography } from "@/components/ui/Typography";

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

export default function AudioPreview({
  uri,
  authHeader,
}: {
  uri: string;
  authHeader: string;
}) {
  const player = useAudioPlayer({ uri, headers: { Authorization: authHeader } });
  const status = useAudioPlayerStatus(player);

  // Allow playback even when the device is on silent (iOS).
  useEffect(() => {
    void setAudioModeAsync({ playsInSilentMode: true });
  }, []);

  const progress =
    status.duration > 0 ? Math.min(status.currentTime / status.duration, 1) : 0;

  const togglePlay = () => {
    if (status.playing) {
      player.pause();
    } else {
      if (status.didJustFinish || status.currentTime >= status.duration) {
        player.seekTo(0);
      }
      player.play();
    }
  };

  return (
    <View style={styles.container}>
      <Pressable
        style={styles.playButton}
        onPress={togglePlay}
        disabled={!status.isLoaded}
        accessibilityLabel={status.playing ? "Pause" : "Play"}
      >
        <Typography variant="titleLg" style={styles.playGlyph}>
          {status.playing ? "❚❚" : "▶"}
        </Typography>
      </Pressable>

      <View style={styles.track}>
        <View style={[styles.trackFill, { width: `${progress * 100}%` }]} />
      </View>

      <Typography variant="caption" tone="secondary">
        {formatTime(status.currentTime)} / {formatTime(status.duration)}
      </Typography>

      {!status.isLoaded ? (
        <Typography variant="caption" tone="tertiary" style={styles.loading}>
          Loading audio…
        </Typography>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    gap: spacing.lg,
    padding: spacing.xl,
  },
  playButton: {
    width: 72,
    height: 72,
    borderRadius: 36,
    backgroundColor: colors.accentPurple,
    justifyContent: "center",
    alignItems: "center",
  },
  playGlyph: {
    color: "#fff",
  },
  track: {
    width: "100%",
    height: 6,
    borderRadius: radius.sm,
    backgroundColor: "rgba(255,255,255,0.12)",
    overflow: "hidden",
  },
  trackFill: {
    height: "100%",
    backgroundColor: colors.accentPurple,
  },
  loading: {
    marginTop: spacing.sm,
  },
});
