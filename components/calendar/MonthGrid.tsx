"use client";

import { DateTime } from "luxon";
import type { ButtonHTMLAttributes, KeyboardEvent, MouseEvent } from "react";
import { forwardRef } from "react";
import { useTranslation } from "@/hooks/useTranslation";
import { cn } from "@/lib/utils";
import { formatOccurrenceTime, intlLocale } from "./calendar-locale";
import { EventHoverCard } from "./EventHoverCard";
import { resolveEventColor } from "./event-colors";
import type { CalendarOccurrence } from "./types";

// ─── Time-of-day offset algorithm (calendar_rework_plan.md's UI spec
// addendum / amendment 15) — deterministic, in-flow chip positioning that
// makes a 9 AM chip sit visibly higher in its cell than a 2 PM chip, without
// scaling cells to 24h or clipping overflow. Chip height MUST equal CHIP_PX
// exactly (see EventChip's inline height/lineHeight below) for the margin
// math to reproduce the intended cumulative offsets.
const CHIP_PX = 20;
const GAP_PX = 2;
const TRACK_PX = 60;

// A known Sunday, used purely as a stable reference to format weekday names
// in rotation order — the actual date is irrelevant, only its day-of-week.
const REFERENCE_SUNDAY = DateTime.fromObject({ year: 2023, month: 1, day: 1 });

/** Returns the 42 (6×7) grid days for `visibleMonth`, padded with
 *  adjacent-month days so the grid always starts on `firstDay` (0=Sun..6=Sat). */
export function getMonthGridDays(visibleMonth: DateTime, firstDay: number): DateTime[] {
  const monthStart = visibleMonth.startOf("month");
  const jsWeekday = monthStart.weekday % 7; // luxon: Mon=1..Sun=7 -> Sun=0..Sat=6
  const diff = (jsWeekday - firstDay + 7) % 7;
  const gridStart = monthStart.minus({ days: diff });
  return Array.from({ length: 42 }, (_, i) => gridStart.plus({ days: i }));
}

function weekdayShortNames(locale: string, firstDay: number): string[] {
  const formatter = new Intl.DateTimeFormat(intlLocale(locale), { weekday: "short" });
  return Array.from({ length: 7 }, (_, i) =>
    formatter.format(REFERENCE_SUNDAY.plus({ days: (firstDay + i) % 7 }).toJSDate()),
  );
}

/** Full weekday names (e.g. "Tuesday"), same rotation order as
 *  `weekdayShortNames` — used for the header cells' aria-label only, the
 *  visible text stays the short form. */
function weekdayLongNames(locale: string, firstDay: number): string[] {
  const formatter = new Intl.DateTimeFormat(intlLocale(locale), { weekday: "long" });
  return Array.from({ length: 7 }, (_, i) =>
    formatter.format(REFERENCE_SUNDAY.plus({ days: (firstDay + i) % 7 }).toJSDate()),
  );
}

function dayKey(d: Date): string {
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

/** Per-day chip `marginTop`s implementing the exact offset algorithm:
 *  `desired = floor(((localHour + localMinute/60) / 24) * TRACK_PX)`,
 *  `top_i = max(desired, i === 0 ? 0 : top_{i-1} + CHIP_PX + GAP_PX)`,
 *  rendered as `marginTop = top_i - (i === 0 ? 0 : top_{i-1} + CHIP_PX)` so
 *  normal document flow reproduces the cumulative offsets — no absolute
 *  positioning, so overflow simply grows the row (min-height only). */
function computeChipMarginTops(dayOccurrences: CalendarOccurrence[]): number[] {
  const tops: number[] = [];
  const margins: number[] = [];
  dayOccurrences.forEach((occ, i) => {
    const local = new Date(occ.start);
    const fraction = local.getHours() + local.getMinutes() / 60;
    const desired = Math.floor((fraction / 24) * TRACK_PX);
    const top = i === 0 ? desired : Math.max(desired, tops[i - 1] + CHIP_PX + GAP_PX);
    tops.push(top);
    const prevBottom = i === 0 ? 0 : tops[i - 1] + CHIP_PX;
    margins.push(top - prevBottom);
  });
  return margins;
}

interface MonthGridProps {
  visibleMonth: DateTime;
  occurrences: CalendarOccurrence[];
  isPrivileged: boolean;
  /** App locale code (useTranslation's currentLanguage). */
  locale: string;
  firstDay: number;
  /** Only ever called when `isPrivileged`. */
  onDayClick: (day: DateTime) => void;
  /** Click on a weekday header cell. `jsWeekday` is 0=Sun..6=Sat. Only ever called when `isPrivileged`. */
  onWeekdayHeaderClick: (jsWeekday: number) => void;
  onEventClick: (occurrence: CalendarOccurrence) => void;
}

export function MonthGrid({
  visibleMonth,
  occurrences,
  isPrivileged,
  locale,
  firstDay,
  onDayClick,
  onWeekdayHeaderClick,
  onEventClick,
}: MonthGridProps) {
  const { t } = useTranslation();
  const days = getMonthGridDays(visibleMonth, firstDay);
  const weekdayNames = weekdayShortNames(locale, firstDay);
  const weekdayFullNames = weekdayLongNames(locale, firstDay);
  const today = new Date();
  const todayKey = dayKey(today);
  const monthNumber = visibleMonth.month;
  const yearNumber = visibleMonth.year;

  const occurrencesByDay = new Map<string, CalendarOccurrence[]>();
  for (const occ of occurrences) {
    const key = dayKey(new Date(occ.start));
    const list = occurrencesByDay.get(key);
    if (list) list.push(occ);
    else occurrencesByDay.set(key, [occ]);
  }
  for (const list of occurrencesByDay.values()) {
    list.sort((a, b) => new Date(a.start).getTime() - new Date(b.start).getTime());
  }

  return (
    <div className="overflow-hidden rounded-[var(--radius-md)] border border-[var(--border-subtle)]">
      <div className="grid grid-cols-7 gap-px bg-[var(--border-subtle)]">
        {weekdayNames.map((name, i) => {
          const headerCellClass =
            "bg-[var(--bg-secondary)] px-2 py-1.5 text-center text-xs font-medium text-[var(--text-tertiary)]";
          if (!isPrivileged) {
            return (
              <div key={name} className={headerCellClass}>
                {name}
              </div>
            );
          }
          const jsWeekday = (firstDay + i) % 7;
          const createLabel = t("calendar.weekdayHeaderCreate", { day: weekdayFullNames[i] });
          return (
            <button
              key={name}
              type="button"
              onClick={() => onWeekdayHeaderClick(jsWeekday)}
              aria-label={createLabel}
              title={createLabel}
              className={cn(
                headerCellClass,
                "w-full cursor-pointer outline-none hover:bg-[var(--bg-tertiary)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-purple)]",
              )}
            >
              {name}
            </button>
          );
        })}
      </div>
      <div className="grid auto-rows-[minmax(84px,auto)] grid-cols-7 gap-px bg-[var(--border-subtle)] md:auto-rows-[minmax(110px,auto)]">
        {days.map((day) => {
          const key = dayKey(day.toJSDate());
          const dayOccurrences = occurrencesByDay.get(key) ?? [];
          return (
            <DayCell
              key={key}
              day={day}
              isCurrentMonth={day.month === monthNumber && day.year === yearNumber}
              isToday={key === todayKey}
              occurrences={dayOccurrences}
              isPrivileged={isPrivileged}
              locale={locale}
              onDayClick={onDayClick}
              onEventClick={onEventClick}
            />
          );
        })}
      </div>
    </div>
  );
}

interface DayCellProps {
  day: DateTime;
  isCurrentMonth: boolean;
  isToday: boolean;
  occurrences: CalendarOccurrence[];
  isPrivileged: boolean;
  locale: string;
  onDayClick: (day: DateTime) => void;
  onEventClick: (occurrence: CalendarOccurrence) => void;
}

function DayCell({
  day,
  isCurrentMonth,
  isToday,
  occurrences,
  isPrivileged,
  locale,
  onDayClick,
  onEventClick,
}: DayCellProps) {
  const { t } = useTranslation();
  const margins = computeChipMarginTops(occurrences);
  const clickable = isPrivileged;
  const dayLabel = clickable
    ? t("calendar.dayCreate", {
        date: new Intl.DateTimeFormat(intlLocale(locale), { dateStyle: "full" }).format(
          day.toJSDate(),
        ),
      })
    : undefined;

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!clickable) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onDayClick(day);
    }
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: role="button"/tabIndex/onClick are applied conditionally (only when `clickable`) — a static div otherwise
    // biome-ignore lint/a11y/useAriaPropsSupportedByRole: aria-label is only present when the conditional role is "button"
    <div
      role={clickable ? "button" : undefined}
      tabIndex={clickable ? 0 : undefined}
      aria-label={dayLabel}
      title={dayLabel}
      onClick={clickable ? () => onDayClick(day) : undefined}
      onKeyDown={handleKeyDown}
      className={cn(
        "flex flex-col gap-1 bg-[var(--bg-secondary)] p-1.5",
        !isCurrentMonth && "opacity-40",
        clickable &&
          "cursor-pointer outline-none hover:bg-[var(--bg-tertiary)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-purple)]",
      )}
      style={
        isToday
          ? { background: "color-mix(in srgb, var(--accent-purple) 8%, var(--bg-secondary))" }
          : undefined
      }
    >
      <div className="flex justify-end">
        <span
          className={cn(
            "text-xs",
            isToday ? "font-semibold text-[var(--accent-purple)]" : "text-[var(--text-tertiary)]",
          )}
        >
          {day.day}
        </span>
      </div>
      <div className="flex flex-col">
        {occurrences.map((occ, i) => (
          <EventHoverCard
            key={`${occ.eventId}::${occ.occurrenceStart}`}
            occurrence={occ}
            locale={locale}
          >
            <EventChip
              occurrence={occ}
              locale={locale}
              marginTop={margins[i]}
              onClick={(e) => {
                e.stopPropagation();
                onEventClick(occ);
              }}
            />
          </EventHoverCard>
        ))}
      </div>
    </div>
  );
}

interface EventChipProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onClick" | "style"> {
  occurrence: CalendarOccurrence;
  locale: string;
  marginTop: number;
  onClick: (e: MouseEvent<HTMLButtonElement>) => void;
}

// forwardRef + spread `...rest` so this survives being passed through
// EventHoverCard's `HoverCardPrimitive.Trigger asChild`: Radix's Slot clones
// this element with its own ref and pointer/focus handlers (onPointerEnter,
// onPointerLeave, onFocus, onBlur) merged in — without forwarding both the
// ref and the rest props to the real <button>, those handlers are silently
// dropped and the hover card never opens.
const EventChip = forwardRef<HTMLButtonElement, EventChipProps>(function EventChip(
  { occurrence, locale, marginTop, onClick, ...rest },
  ref,
) {
  const color = resolveEventColor(occurrence.color);
  const time = formatOccurrenceTime(occurrence.start, locale);

  return (
    <button
      ref={ref}
      type="button"
      onClick={onClick}
      aria-label={`${time} – ${occurrence.title}`}
      className="w-full shrink-0 truncate rounded-[var(--radius-sm)] px-1.5 text-left text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-purple)] focus-visible:ring-offset-1"
      style={{
        marginTop,
        height: CHIP_PX,
        lineHeight: `${CHIP_PX}px`,
        background: color.bg,
        color: color.text,
      }}
      {...rest}
    >
      {time} {occurrence.title}
    </button>
  );
});
