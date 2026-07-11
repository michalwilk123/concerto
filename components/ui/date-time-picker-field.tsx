"use client";

import { CalendarClock } from "lucide-react";
import { useMemo, useState } from "react";
import { DayPicker } from "react-day-picker";

import { firstDayOfWeek, intlLocale } from "@/components/calendar/calendar-locale";
import { dateInputToLocalDate, localDateToDateInput } from "@/components/calendar/tz-utils";
import {
  datePickerTriggerClass,
  dayPickerClassNames,
  resolveDir,
} from "@/components/ui/date-picker-field";
import { resolveDayPickerLocale } from "@/components/ui/date-picker-locales";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { TextInput } from "@/components/ui/text-input";
import { Typography } from "@/components/ui/typography";
import { useTranslation } from "@/hooks/useTranslation";
import { cn } from "@/lib/utils";

interface DateTimePickerFieldProps {
  /** "YYYY-MM-DD" */
  dateValue: string;
  /** "HH:mm" */
  timeValue: string;
  onChange: (date: string, time: string) => void;
  disabled?: boolean;
  id?: string;
  "aria-invalid"?: boolean;
  "aria-describedby"?: string;
}

/**
 * The merged single date+time control for event/meeting start times (see
 * calendar_datepicker_decision.md §4.4) — one trigger button, one popover,
 * containing a themed DayPicker grid stacked above a native time input. This
 * preserves the single merged <input type="datetime-local">-style field it
 * replaces (deliberately merged from two fields at Michał's request — must
 * not regress to two separate top-level fields).
 */
export function DateTimePickerField({
  dateValue,
  timeValue,
  onChange,
  disabled,
  id,
  "aria-invalid": ariaInvalid,
  "aria-describedby": ariaDescribedBy,
}: DateTimePickerFieldProps) {
  const { t, currentLanguage } = useTranslation();
  const [open, setOpen] = useState(false);

  const displayValue = useMemo(() => {
    try {
      const formattedDate = new Intl.DateTimeFormat(intlLocale(currentLanguage), {
        dateStyle: "medium",
      }).format(dateInputToLocalDate(dateValue));
      return `${formattedDate}, ${timeValue}`;
    } catch {
      return `${dateValue}, ${timeValue}`;
    }
  }, [dateValue, timeValue, currentLanguage]);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          id={id}
          disabled={disabled}
          aria-invalid={ariaInvalid}
          aria-describedby={ariaDescribedBy}
          className={cn(datePickerTriggerClass, "justify-start")}
        >
          <span className="truncate">{displayValue}</span>
          <CalendarClock
            className="h-3.5 w-3.5 shrink-0 opacity-60 rtl:scale-x-[-1] ml-auto"
            aria-hidden
          />
        </button>
      </PopoverTrigger>
      <PopoverContent className="flex flex-col gap-3">
        <DayPicker
          mode="single"
          selected={dateInputToLocalDate(dateValue)}
          onSelect={(d) => {
            if (d) onChange(localDateToDateInput(d), timeValue);
          }}
          locale={resolveDayPickerLocale(currentLanguage)}
          weekStartsOn={firstDayOfWeek(currentLanguage) as 0 | 1 | 2 | 3 | 4 | 5 | 6}
          dir={resolveDir()}
          defaultMonth={dateInputToLocalDate(dateValue)}
          classNames={dayPickerClassNames}
        />
        <div className="flex items-end gap-2 border-t border-[var(--border-subtle)] pt-3">
          <label htmlFor={`${id ?? "datetime-picker"}-time`} className="flex flex-1 flex-col gap-1">
            <Typography as="span" variant="caption" tone="tertiary">
              {t("datePicker.timeLabel")}
            </Typography>
            <TextInput
              id={`${id ?? "datetime-picker"}-time`}
              type="time"
              value={timeValue}
              onChange={(e) => onChange(dateValue, e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  setOpen(false);
                }
              }}
              style={{ width: "100%" }}
            />
          </label>
          <button
            type="button"
            onClick={() => setOpen(false)}
            className="h-9 shrink-0 rounded-[var(--radius-md)] bg-[var(--accent-purple)] px-3 text-[0.8rem] font-medium text-white transition-colors hover:bg-[var(--accent-purple-hover)]"
          >
            {t("datePicker.done")}
          </button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
