"use client";

import * as HoverCardPrimitive from "@radix-ui/react-hover-card";
import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { formatDurationMinutes } from "@/components/ui/duration-picker";
import { floatingSurfaceClass } from "@/components/ui/tooltip";
import { useTranslation } from "@/hooks/useTranslation";
import { cn } from "@/lib/utils";
import { formatOccurrenceTime, intlLocale } from "./calendar-locale";
import { resolveEventColor } from "./event-colors";
import type { CalendarOccurrence } from "./types";

// Composes the shared floating-surface tokens (components/ui/tooltip.tsx's
// floatingSurfaceClass) with this card's own sizing/padding/motion.
const hoverCardContentClass = cn(
  floatingSurfaceClass,
  "w-72 max-w-[calc(100vw-24px)] p-3 text-sm",
  "animate-in fade-in-0 zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95",
);

interface EventHoverCardProps {
  occurrence: CalendarOccurrence;
  /** App locale code (useTranslation's currentLanguage) — converted to a
   *  BCP-47 tag internally for Intl formatting. */
  locale: string;
  /** The chip element — wrapped as the hover trigger via `asChild`. Radix
   *  HoverCard only opens on pointer hover, so it's automatically inert on
   *  touch devices. */
  children: ReactNode;
}

/** Read-only rich popover shown on desktop hover over a month-grid event chip. */
export function EventHoverCard({ occurrence, locale, children }: EventHoverCardProps) {
  const { t } = useTranslation();
  const color = resolveEventColor(occurrence.color);
  const bcp47 = intlLocale(locale);
  const start = new Date(occurrence.start);

  const dateLine = start.toLocaleDateString(bcp47, {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  });
  const timeLine = `${formatOccurrenceTime(start, locale)} · ${formatDurationMinutes(occurrence.durationMinutes)}`;
  const isMeeting = occurrence.source === "meeting" || Boolean(occurrence.meetingId);

  return (
    <HoverCardPrimitive.Root openDelay={150}>
      <HoverCardPrimitive.Trigger asChild>{children}</HoverCardPrimitive.Trigger>
      <HoverCardPrimitive.Portal>
        <HoverCardPrimitive.Content
          side="top"
          align="start"
          sideOffset={6}
          className={hoverCardContentClass}
        >
          <div style={{ display: "flex", alignItems: "flex-start", gap: 8 }}>
            <span
              aria-hidden
              style={{
                width: 10,
                height: 10,
                borderRadius: 999,
                background: color.bg,
                marginTop: 5,
                flexShrink: 0,
              }}
            />
            <div style={{ minWidth: 0, flex: 1, display: "flex", flexDirection: "column", gap: 4 }}>
              <div style={{ fontWeight: 600, wordBreak: "break-word" }}>{occurrence.title}</div>
              <div style={{ color: "var(--text-secondary)" }}>{dateLine}</div>
              <div style={{ color: "var(--text-secondary)" }}>{timeLine}</div>
              {occurrence.location && (
                <div style={{ color: "var(--text-secondary)" }}>{occurrence.location}</div>
              )}
              {occurrence.isRecurring && (
                <div style={{ color: "var(--text-tertiary)", fontSize: "0.8rem" }}>
                  {t("calendar.hover.repeatsWeekly")}
                </div>
              )}
              {occurrence.description && (
                <div
                  className="line-clamp-4"
                  style={{ color: "var(--text-secondary)", whiteSpace: "pre-wrap" }}
                >
                  {occurrence.description}
                </div>
              )}
              {isMeeting && (
                <div>
                  <Badge label={t("calendar.source.meeting")} color="var(--accent-purple)" />
                </div>
              )}
            </div>
          </div>
        </HoverCardPrimitive.Content>
      </HoverCardPrimitive.Portal>
    </HoverCardPrimitive.Root>
  );
}
