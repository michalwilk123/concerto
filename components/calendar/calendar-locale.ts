// Maps the app's own locale codes (i18n/config.ts's SUPPORTED_LOCALES) to
// BCP-47 language tags for Intl formatting (weekday/month names), and to
// each locale's first-day-of-week convention. Replaces the old FullCalendar
// locale-object imports (FullCalendar has been removed from the calendar UI)
// — the only two things this app ever needed from FC's locale data were the
// week-start day and localized weekday names, both of which the built-in
// Intl API already provides once given a valid BCP-47 tag. The app's own
// locale codes aren't always valid/meaningful BCP-47 tags (e.g. "ua" for
// Ukrainian, "eng" for English), so they're translated here first.
const APP_LOCALE_TO_BCP47: Record<string, string> = {
  eng: "en",
  pl: "pl",
  it: "it",
  es: "es",
  ua: "uk",
  ru: "ru",
  ar: "ar",
  fr: "fr",
  de: "de",
};

// 0 = Sunday .. 6 = Saturday.
const DEFAULT_FIRST_DAY = 1; // Monday

// Locales whose week conventionally starts on a day other than Monday —
// mirrors the previous FullCalendar locale data's `week.dow` values (every
// shipped locale used Monday except Arabic, which used Saturday).
const FIRST_DAY_OVERRIDES: Record<string, number> = {
  ar: 6,
};

/** Resolves a BCP-47 language tag Intl can use for a given app locale code. */
export function intlLocale(appLocale: string): string {
  return APP_LOCALE_TO_BCP47[appLocale] ?? appLocale;
}

/** First day of the week (0 = Sunday .. 6 = Saturday) for an app locale code. */
export function firstDayOfWeek(appLocale: string): number {
  return FIRST_DAY_OVERRIDES[appLocale] ?? DEFAULT_FIRST_DAY;
}

/** Formats an instant as a 24-hour "HH:mm" time in `appLocale` — the single
 *  `{ hour: "2-digit", minute: "2-digit", hourCycle: "h23" }` spec shared by
 *  the event detail modal, hover card, and month-grid chips. */
export function formatOccurrenceTime(isoOrDate: string | Date, appLocale: string): string {
  const date = typeof isoOrDate === "string" ? new Date(isoOrDate) : isoOrDate;
  return new Intl.DateTimeFormat(intlLocale(appLocale), {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date);
}
