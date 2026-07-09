import { useRouter } from "expo-router";
import type { ReactNode } from "react";
import { Alert, Linking, Modal, ScrollView, StyleSheet, View } from "react-native";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { IconButton } from "@/components/ui/IconButton";
import { Typography } from "@/components/ui/Typography";
import { colors, spacing } from "@/constants/theme";
import { colorForSource, labelForSource, toneForSource } from "@/lib/calendar-colors";
import { formatOccurrenceDateRange } from "@/lib/calendar-utils";
import type { CalendarOccurrence } from "@/lib/types";

interface EventDetailModalProps {
  occurrence: CalendarOccurrence | null;
  onClose: () => void;
}

function accessPolicyLabel(policy: string): string {
  if (policy === "link") return "Anyone with the link";
  if (policy === "assigned") return "Assigned participants";
  return "Group members";
}

function entryPolicyLabel(policy: string): string {
  if (policy === "at_start") return "At the scheduled start";
  if (policy === "anytime") return "Anytime";
  return "After a host joins";
}

/** Prefixes a bare `example.com`-style link with `https://` so
 *  `Linking.openURL` doesn't reject it for lacking a scheme. Links that
 *  already carry a scheme (`https://`, `mailto:`, etc. — anything with
 *  `://`) are passed through unchanged. */
function normalizeExternalLink(link: string): string {
  return link.includes("://") ? link : `https://${link}`;
}

/** Read-only occurrence detail (Ticket 17). Mirrors the web client's
 *  components/calendar/EventDetailModal.tsx layout/fields, minus the
 *  edit/delete actions (never available on mobile). Meeting occurrences —
 *  or group/general events with a linked meeting — get a Join button that
 *  reuses the app's existing join flow: navigating to meeting-detail with
 *  {meetingId, meetingName}, exactly like meetings.tsx's handleJoin. */
export function EventDetailModal({ occurrence, onClose }: EventDetailModalProps) {
  const router = useRouter();

  if (!occurrence) return null;

  const color = colorForSource(occurrence.source);

  const handleJoin = () => {
    if (!occurrence.meetingId) return;
    const meetingId = occurrence.meetingId;
    onClose();
    router.push({
      pathname: "/(main)/meeting-detail",
      params: { meetingId, meetingName: occurrence.title },
    });
  };

  const handleOpenLink = () => {
    if (!occurrence.externalLink) return;
    const url = normalizeExternalLink(occurrence.externalLink);
    Linking.openURL(url).catch(() => {
      Alert.alert("Couldn't open link", "This link couldn't be opened.");
    });
  };

  return (
    <Modal visible animationType="slide" onRequestClose={onClose} statusBarTranslucent>
      <View style={styles.container}>
        <View style={styles.header}>
          <View style={[styles.dot, { backgroundColor: color }]} />
          <Typography variant="titleMd" numberOfLines={2} style={styles.title}>
            {occurrence.title}
          </Typography>
          <IconButton glyph="✕" onPress={onClose} accessibilityLabel="Close" />
        </View>

        <ScrollView contentContainerStyle={styles.body}>
          <Badge
            label={labelForSource(occurrence.source)}
            tone={toneForSource(occurrence.source)}
            style={styles.badge}
          />

          <DetailRow label="Date">{formatOccurrenceDateRange(occurrence)}</DetailRow>

          {occurrence.location && <DetailRow label="Location">{occurrence.location}</DetailRow>}

          {occurrence.externalLink && (
            <DetailRow label="Link">
              <Typography variant="bodySm" style={styles.link} onPress={handleOpenLink}>
                {occurrence.externalLink}
              </Typography>
            </DetailRow>
          )}

          {occurrence.description && (
            <DetailRow label="Description">{occurrence.description}</DetailRow>
          )}

          {occurrence.source !== "meeting" && occurrence.meetingId && (
            <DetailRow label="Linked meeting">This event is linked to a meeting</DetailRow>
          )}

          {occurrence.source === "meeting" && (
            <>
              {occurrence.accessPolicy && (
                <DetailRow label="Access">{accessPolicyLabel(occurrence.accessPolicy)}</DetailRow>
              )}
              {occurrence.entryPolicy && (
                <DetailRow label="Entry">{entryPolicyLabel(occurrence.entryPolicy)}</DetailRow>
              )}
              {occurrence.requiresApproval !== undefined && (
                <DetailRow label="Approval">
                  {occurrence.requiresApproval ? "Required" : "Not required"}
                </DetailRow>
              )}
            </>
          )}
        </ScrollView>

        <View style={styles.footer}>
          <Button title="Close" onPress={onClose} variant="ghost" size="md" />
          {occurrence.meetingId && (
            <Button title="Join meeting" onPress={handleJoin} variant="primary" size="md" />
          )}
        </View>
      </View>
    </Modal>
  );
}

function DetailRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <View style={styles.row}>
      <Typography variant="overline" tone="tertiary" style={styles.rowLabel}>
        {label}
      </Typography>
      <Typography variant="bodySm" tone="secondary">
        {children}
      </Typography>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.bgPrimary,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    paddingTop: spacing.xl + spacing.lg,
    backgroundColor: colors.bgSecondary,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSubtle,
  },
  dot: {
    width: 10,
    height: 10,
    borderRadius: 5,
  },
  title: {
    flex: 1,
  },
  body: {
    padding: spacing.lg,
    gap: spacing.md,
  },
  badge: {
    marginBottom: spacing.xs,
  },
  row: {
    gap: 2,
  },
  rowLabel: {
    marginBottom: 2,
  },
  link: {
    color: colors.accentPurple,
  },
  footer: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: spacing.sm,
    padding: spacing.lg,
    borderTopWidth: 1,
    borderTopColor: colors.borderSubtle,
  },
});
