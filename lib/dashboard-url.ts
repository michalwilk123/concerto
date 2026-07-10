export type DashboardTab = "repertoires" | "calendar" | "meetings" | "audio" | "translations";

const DEFAULT_TAB: DashboardTab = "repertoires";

/** Pre-Ticket-4 tab values, mapped to their renamed equivalents so old links keep working. */
const LEGACY_TAB_ALIASES: Record<string, DashboardTab> = {
  files: "repertoires",
};

const VALID_TABS: ReadonlySet<DashboardTab> = new Set([
  "repertoires",
  "calendar",
  "meetings",
  "audio",
  "translations",
]);

/**
 * Normalizes a raw `?tab=` query value into a known `DashboardTab`: maps legacy
 * aliases (e.g. the pre-rename `files`) to their current name, and falls back to
 * the default tab for anything missing or unrecognized.
 */
export function normalizeDashboardTab(raw: string | null | undefined): DashboardTab {
  if (!raw) return DEFAULT_TAB;
  const alias = LEGACY_TAB_ALIASES[raw];
  if (alias) return alias;
  return VALID_TABS.has(raw as DashboardTab) ? (raw as DashboardTab) : DEFAULT_TAB;
}

interface BuildDashboardUrlOptions {
  folderId?: string | null;
  tab?: DashboardTab;
  meetingId?: string | null;
  /** Selected language code for the translations editor (tab=translations). */
  lang?: string | null;
}

export function buildDashboardUrl(groupId: string, options: BuildDashboardUrlOptions = {}): string {
  const params = new URLSearchParams();
  if (options.folderId) params.set("folderId", options.folderId);
  if (options.tab && options.tab !== DEFAULT_TAB) params.set("tab", options.tab);
  if (options.meetingId) params.set("meetingId", options.meetingId);
  if (options.lang) params.set("lang", options.lang);

  const query = params.toString();
  return query ? `/dashboard/${groupId}?${query}` : `/dashboard/${groupId}`;
}
