"use client";

import { CalendarDays } from "lucide-react";
import { useMemo, useState } from "react";
import { DayPicker, type Matcher } from "react-day-picker";

import { firstDayOfWeek, intlLocale } from "@/components/calendar/calendar-locale";
import { dateInputToLocalDate, localDateToDateInput } from "@/components/calendar/tz-utils";
import { resolveDayPickerLocale } from "@/components/ui/date-picker-locales";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useTranslation } from "@/hooks/useTranslation";
import { cn } from "@/lib/utils";

/**
 * Tailwind classNames mapping DayPicker's overridable UI slots onto our
 * CSS-variable design tokens (see app/globals.css) — no bundled DayPicker
 * stylesheet is imported, and no hardcoded hex colors, so this looks correct
 * in both `:root` and `:root[data-theme="dark"]`. `selected`/`today`/
 * `disabled`/`outside` are modifier classes applied to the day *cell*
 * (`<td>`) by the library, styled here via a `[&>button]:` child-combinator
 * so they reach the actual day *button* inside — see
 * calendar_datepicker_decision.md §4.6.
 */
export const dayPickerClassNames = {
  root: "text-[var(--text-primary)]",
  months: "flex flex-col",
  month: "flex flex-col gap-2",
  nav: "flex items-center justify-between px-1 pb-1",
  button_previous: cn(
    "inline-flex h-7 w-7 items-center justify-center rounded-[var(--radius-sm)]",
    "text-[var(--text-secondary)] hover:bg-[var(--bg-tertiary)]",
    "disabled:opacity-30 disabled:pointer-events-none",
  ),
  button_next: cn(
    "inline-flex h-7 w-7 items-center justify-center rounded-[var(--radius-sm)]",
    "text-[var(--text-secondary)] hover:bg-[var(--bg-tertiary)]",
    "disabled:opacity-30 disabled:pointer-events-none",
  ),
  chevron: "h-4 w-4 fill-current",
  month_caption: "flex items-center justify-center h-8 text-sm font-medium",
  caption_label: "text-[var(--text-primary)]",
  month_grid: "w-full border-collapse border-spacing-0",
  weekdays: "",
  weekday: "text-[var(--text-tertiary)] text-xs font-normal pb-1 w-9",
  weeks: "",
  week: "",
  day: "p-0.5 text-center align-middle",
  day_button: cn(
    "inline-flex h-8 w-8 items-center justify-center rounded-[var(--radius-sm)] text-sm",
    "text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-tertiary)]",
    "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-purple)]",
  ),
  selected: cn(
    "[&>button]:bg-[var(--accent-purple)] [&>button]:text-white",
    "[&>button]:hover:bg-[var(--accent-purple-hover)]",
  ),
  today:
    "[&>button]:font-semibold [&>button]:underline [&>button]:decoration-[var(--accent-purple)] [&>button]:underline-offset-2",
  disabled:
    "[&>button]:opacity-30 [&>button]:cursor-not-allowed [&>button]:pointer-events-none [&>button]:text-[var(--text-tertiary)] [&>button]:hover:bg-transparent",
  outside: "[&>button]:text-[var(--text-tertiary)] [&>button]:opacity-60",
  hidden: "invisible",
};

/** Trigger button styled to match TextInput/SelectTrigger's default look (components/ui/text-input.tsx, components/ui/select.tsx). */
export const datePickerTriggerClass = cn(
  "flex w-full items-center justify-between gap-2 rounded-[var(--radius-md)] h-9 px-3",
  "bg-[var(--bg-tertiary)] border border-[var(--border-default)] text-[var(--text-primary)] text-[0.84rem]",
  "transition-colors hover:bg-[var(--bg-elevated)] focus:outline-none focus:ring-1 focus:ring-[var(--accent-purple)]",
  "disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer",
  "aria-[invalid=true]:border-[var(--status-error-border)]",
);

/** Resolves the document's writing direction, client-side only — never read during SSR (see decision doc's risk notes; mirrors getBrowserTimeZone()'s client-only-inside-useMemo pattern). */
export function resolveDir(): "ltr" | "rtl" {
  if (typeof document === "undefined") return "ltr";
  return document.documentElement.dir === "rtl" ? "rtl" : "ltr";
}

interface DatePickerFieldProps {
  /** "YYYY-MM-DD", matching the app-wide date-input string convention (rrule-builder.ts / tz-utils.ts) — avoids a parallel Date-object convention creeping into form state. */
  value: string | null;
  onChange: (value: string | null) => void;
  /** "YYYY-MM-DD" inclusive lower bound. */
  minDate?: string;
  /** 0=Sunday..6=Saturday (JS Date#getDay() convention — see weekdayNumberForDateInput in rrule-builder.ts). When set, every day that isn't this weekday is disabled and unclickable; this is the ONLY supported way to constrain selection (no silent snapping — see calendar_datepicker_decision.md requirement #0). */
  allowedWeekday?: number;
  placeholder?: string;
  disabled?: boolean;
  id?: string;
  "aria-invalid"?: boolean;
  "aria-describedby"?: string;
}

export function DatePickerField({
  value,
  onChange,
  minDate,
  allowedWeekday,
  placeholder,
  disabled,
  id,
  "aria-invalid": ariaInvalid,
  "aria-describedby": ariaDescribedBy,
}: DatePickerFieldProps) {
  const { t, currentLanguage } = useTranslation();
  const [open, setOpen] = useState(false);

  const disabledMatcher = useMemo<Matcher[]>(() => {
    const matchers: Matcher[] = [];
    if (minDate) matchers.push({ before: dateInputToLocalDate(minDate) });
    if (allowedWeekday !== undefined) {
      matchers.push((date: Date) => date.getDay() !== allowedWeekday);
    }
    return matchers;
  }, [minDate, allowedWeekday]);

  const displayValue = useMemo(() => {
    if (!value) return null;
    try {
      return new Intl.DateTimeFormat(intlLocale(currentLanguage), { dateStyle: "medium" }).format(
        dateInputToLocalDate(value),
      );
    } catch {
      return value;
    }
  }, [value, currentLanguage]);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          id={id}
          disabled={disabled}
          aria-invalid={ariaInvalid}
          aria-describedby={ariaDescribedBy}
          className={datePickerTriggerClass}
        >
          <span className={cn(!displayValue && "text-[var(--text-tertiary)]")}>
            {displayValue ?? placeholder ?? t("datePicker.placeholder")}
          </span>
          <CalendarDays className="h-3.5 w-3.5 shrink-0 opacity-60 rtl:scale-x-[-1]" aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent>
        <DayPicker
          mode="single"
          selected={value ? dateInputToLocalDate(value) : undefined}
          onSelect={(d) => {
            onChange(d ? localDateToDateInput(d) : null);
            setOpen(false);
          }}
          disabled={disabledMatcher}
          locale={resolveDayPickerLocale(currentLanguage)}
          weekStartsOn={firstDayOfWeek(currentLanguage) as 0 | 1 | 2 | 3 | 4 | 5 | 6}
          dir={resolveDir()}
          defaultMonth={dateInputToLocalDate(value ?? minDate ?? localDateToDateInput(new Date()))}
          classNames={dayPickerClassNames}
        />
      </PopoverContent>
    </Popover>
  );
}
