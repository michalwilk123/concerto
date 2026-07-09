import type { CalendarSource } from "./types";

// Source is the primary visual distinction per the calendar plan. Colors are
// existing design-system accents (app/globals.css) kept subtle — flat fills,
// no extra per-type coding on top.
export const SOURCE_COLORS: Record<CalendarSource, string> = {
  group_event: "var(--accent-purple)",
  general_event: "var(--accent-orange)",
  meeting: "var(--accent-green)",
};

export function colorForSource(source: CalendarSource): string {
  return SOURCE_COLORS[source];
}
