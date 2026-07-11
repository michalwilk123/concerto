// 8 preset event colors — one shared default ("violet") for everything. Each
// key has a pre-decided black/white text color (never computed at runtime).
// Mirrors lib/services/calendar-service.ts's EVENT_COLORS (server-side) and
// expo-app/lib/calendar-colors.ts (mobile) — keep all three in sync.
export const EVENT_COLORS = {
  violet: { bg: "#8b5cf6", text: "#ffffff" },
  blue: { bg: "#3b82f6", text: "#ffffff" },
  sky: { bg: "#0ea5e9", text: "#000000" },
  teal: { bg: "#14b8a6", text: "#000000" },
  green: { bg: "#22c55e", text: "#000000" },
  amber: { bg: "#f59e0b", text: "#000000" },
  orange: { bg: "#f97316", text: "#000000" },
  rose: { bg: "#f43f5e", text: "#ffffff" },
} as const;

export const DEFAULT_EVENT_COLOR = "violet";

export type EventColorKey = keyof typeof EVENT_COLORS;

export const EVENT_COLOR_KEYS = Object.keys(EVENT_COLORS) as EventColorKey[];

/** Resolves a (possibly unknown/stale) server color key to a palette entry,
 *  falling back to the default when the key isn't recognized. */
export function resolveEventColor(color: string): (typeof EVENT_COLORS)[EventColorKey] {
  return color in EVENT_COLORS
    ? EVENT_COLORS[color as EventColorKey]
    : EVENT_COLORS[DEFAULT_EVENT_COLOR];
}
