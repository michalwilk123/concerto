import { colors } from "@/constants/theme";
import type { CalendarSource } from "@/lib/types";

// Mirrors the web client's components/calendar/calendar-colors.ts, which
// pulls app/globals.css's --accent-purple/-orange/-green. Source is the
// primary visual distinction on both platforms — the hex values below are
// the same accent constants already used elsewhere in constants/theme.ts,
// so the mobile calendar matches the web app's color-coding exactly.
export const SOURCE_COLORS: Record<CalendarSource, string> = {
  group_event: colors.accentPurple,
  general_event: colors.accentOrange,
  meeting: colors.accentGreen,
};

export function colorForSource(source: CalendarSource): string {
  return SOURCE_COLORS[source];
}

const SOURCE_LABELS: Record<CalendarSource, string> = {
  group_event: "Group event",
  general_event: "General event",
  meeting: "Meeting",
};

export function labelForSource(source: CalendarSource): string {
  return SOURCE_LABELS[source];
}

const SOURCE_TONES: Record<CalendarSource, "purple" | "orange" | "green"> = {
  group_event: "purple",
  general_event: "orange",
  meeting: "green",
};

/** Maps a source to the Badge component's `tone` prop. */
export function toneForSource(source: CalendarSource): "purple" | "orange" | "green" {
  return SOURCE_TONES[source];
}
