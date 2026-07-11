// Mirrors the web client's components/calendar/event-colors.ts. Colors are
// now per-event (stored as a key on the occurrence itself), not derived from
// the event's source — every event/meeting picks one of these 8 keys, each
// with a pre-decided (never computed at runtime) black/white text color.
// "violet" is the shared default for meetings (no picker) and any occurrence
// whose color key we don't recognize (e.g. added by a future palette entry
// this build predates).
export const EVENT_COLORS: Record<string, { bg: string; text: string }> = {
  violet: { bg: "#8b5cf6", text: "#ffffff" },
  blue: { bg: "#3b82f6", text: "#ffffff" },
  sky: { bg: "#0ea5e9", text: "#000000" },
  teal: { bg: "#14b8a6", text: "#000000" },
  green: { bg: "#22c55e", text: "#000000" },
  amber: { bg: "#f59e0b", text: "#000000" },
  orange: { bg: "#f97316", text: "#000000" },
  rose: { bg: "#f43f5e", text: "#ffffff" },
};

const DEFAULT_COLOR = EVENT_COLORS.violet;

export function colorForOccurrence(occ: { color: string }): { bg: string; text: string } {
  return EVENT_COLORS[occ.color] ?? DEFAULT_COLOR;
}
