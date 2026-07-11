// Maps the app's own (non-standard) locale codes — i18n/config.ts's
// SUPPORTED_LOCALES — to react-day-picker's locale objects, which localize
// weekday/month names, the caption/nav ARIA labels, and (via each locale's
// own `options.weekStartsOn`) the default first-day-of-week. Two of the
// app's codes aren't a 1:1 match with DayPicker's export names: "ua" (this
// app's code for Ukrainian) -> DayPicker's "uk", and "eng" (this app's code
// for English) -> DayPicker's "enUS". Keep this colocated and commented so
// it doesn't bit-rot silently if a 10th language is added — see
// components/calendar/calendar-locale.ts for the equivalent Intl-based
// mapping used elsewhere in the calendar UI.
import {
  arSA,
  type DayPickerLocale,
  de,
  enUS,
  es,
  fr,
  it,
  pl,
  ru,
  uk,
} from "react-day-picker/locale";

export const DAY_PICKER_LOCALES: Record<string, DayPickerLocale> = {
  eng: enUS,
  pl,
  it,
  es,
  ua: uk,
  ru,
  ar: arSA,
  fr,
  de,
};

/** Resolves a react-day-picker locale object for a given app locale code, falling back to English. */
export function resolveDayPickerLocale(appLocale: string): DayPickerLocale {
  return DAY_PICKER_LOCALES[appLocale] ?? enUS;
}
