// Maps the app's own locale codes (i18n/config.ts's SUPPORTED_LOCALES) to
// FullCalendar locale objects. Individually imported (not
// `@fullcalendar/core/locales-all`) to keep the dynamically-loaded calendar
// bundle lean — only the locales this app actually ships are included.
import type { LocaleInput } from "@fullcalendar/core";
import arLocale from "@fullcalendar/core/locales/ar";
import deLocale from "@fullcalendar/core/locales/de";
import esLocale from "@fullcalendar/core/locales/es";
import frLocale from "@fullcalendar/core/locales/fr";
import itLocale from "@fullcalendar/core/locales/it";
import plLocale from "@fullcalendar/core/locales/pl";
import ruLocale from "@fullcalendar/core/locales/ru";
import ukLocale from "@fullcalendar/core/locales/uk";

// English ("eng") needs no import — FullCalendar's built-in default locale
// data already covers it, so omitting the `locale` prop is enough.
const FC_LOCALES: Record<string, LocaleInput> = {
  pl: plLocale,
  it: itLocale,
  es: esLocale,
  ua: ukLocale,
  ru: ruLocale,
  ar: arLocale,
  fr: frLocale,
  de: deLocale,
};

// Fallback used whenever the app locale isn't in the map above (English, or
// any custom DB-added language without a matching FullCalendar locale).
const DEFAULT_FIRST_DAY = 1; // Monday

/** Resolves the FullCalendar `locale` prop value for an app locale code. */
export function fullCalendarLocale(appLocale: string): LocaleInput | undefined {
  return FC_LOCALES[appLocale];
}

/** Resolves the FullCalendar `firstDay` prop (0 = Sunday .. 6 = Saturday) for
 *  an app locale code, following each locale's own week-start convention
 *  (e.g. Arabic starts on Saturday). Falls back to Monday. */
export function fullCalendarFirstDay(appLocale: string): number {
  const locale = FC_LOCALES[appLocale];
  const dow =
    locale && typeof locale === "object"
      ? (locale as { week?: { dow?: number } }).week?.dow
      : undefined;
  return typeof dow === "number" ? dow : DEFAULT_FIRST_DAY;
}
