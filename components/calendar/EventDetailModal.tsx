"use client";

import { CalendarDays, Clock, ExternalLink, MapPin, Repeat, Video } from "lucide-react";
import { ButtonGroup, type ButtonGroupItem } from "@/components/ui/button-group";
import { formatDurationMinutes } from "@/components/ui/duration-picker";
import { Modal } from "@/components/ui/modal";
import { Typography } from "@/components/ui/typography";
import { useTranslation } from "@/hooks/useTranslation";
import { useRouter } from "@/i18n/navigation";
import { formatOccurrenceTime, intlLocale } from "./calendar-locale";
import { resolveEventColor } from "./event-colors";
import type { CalendarOccurrence } from "./types";

interface EventDetailModalProps {
  occurrence: CalendarOccurrence | null;
  onClose: () => void;
  canManage: boolean;
  onEdit: (occurrence: CalendarOccurrence) => void;
  onDelete: (occurrence: CalendarOccurrence) => void;
}

function formatDateTimeRange(occurrence: CalendarOccurrence, locale: string): string {
  const start = new Date(occurrence.start);
  const end = new Date(occurrence.end);
  const bcp47 = intlLocale(locale);
  const sameDay = start.toDateString() === end.toDateString();
  const dateFmt: Intl.DateTimeFormatOptions = { year: "numeric", month: "short", day: "numeric" };
  const startTime = formatOccurrenceTime(start, locale);
  const endTime = formatOccurrenceTime(end, locale);

  if (sameDay) {
    return `${start.toLocaleDateString(bcp47, dateFmt)}, ${startTime} – ${endTime}`;
  }
  return `${start.toLocaleDateString(bcp47, dateFmt)} ${startTime} – ${end.toLocaleDateString(bcp47, dateFmt)} ${endTime}`;
}

export function EventDetailModal({
  occurrence,
  onClose,
  canManage,
  onEdit,
  onDelete,
}: EventDetailModalProps) {
  const { t, currentLanguage } = useTranslation();
  const router = useRouter();

  if (!occurrence) return null;

  const isMeeting = occurrence.source === "meeting";
  const color = resolveEventColor(occurrence.color);

  const footerActions: ButtonGroupItem[] = [
    { id: "close", label: t("calendar.detail.close"), onClick: onClose },
  ];
  // A meeting join link applies both to meeting-source occurrences (the
  // occurrence IS a scheduled meeting) and to group_event occurrences that
  // have an optional linked meeting (occurrence.meetingId set).
  if (occurrence.meetingId) {
    footerActions.push({
      id: "join",
      label: t("calendar.detail.join"),
      tone: "primary",
      onClick: () => router.push(`/meet/${occurrence.meetingId}`),
    });
  }
  if (canManage && !isMeeting) {
    footerActions.push({
      id: "delete",
      label: t("calendar.detail.delete"),
      tone: "danger",
      onClick: () => onDelete(occurrence),
    });
    footerActions.push({
      id: "edit",
      label: t("calendar.detail.edit"),
      tone: "primary",
      onClick: () => onEdit(occurrence),
    });
  }

  return (
    <Modal open={Boolean(occurrence)} onClose={onClose} maxWidth={460}>
      <div style={{ padding: "var(--space-xl) var(--space-xl) var(--space-lg)" }}>
        <div style={{ display: "flex", alignItems: "flex-start", gap: 10, marginBottom: 16 }}>
          <span
            aria-hidden
            style={{
              width: 10,
              height: 10,
              borderRadius: 999,
              background: color.bg,
              marginTop: 6,
              flexShrink: 0,
            }}
          />
          <Typography as="h2" variant="titleMd" style={{ margin: 0, flex: 1, minWidth: 0 }}>
            {occurrence.title}
          </Typography>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <DetailRow icon={<CalendarDays size={16} />} label={t("calendar.detail.date")}>
            {formatDateTimeRange(occurrence, currentLanguage)}
          </DetailRow>

          <DetailRow icon={<Clock size={16} />} label={t("calendar.detail.duration")}>
            {formatDurationMinutes(occurrence.durationMinutes)}
          </DetailRow>

          {occurrence.isRecurring && (
            <DetailRow icon={<Repeat size={16} />} label={t("calendar.detail.recurrence")}>
              {t("calendar.detail.repeatsWeekly")}
            </DetailRow>
          )}

          {occurrence.location && (
            <DetailRow icon={<MapPin size={16} />} label={t("calendar.detail.location")}>
              {occurrence.location}
            </DetailRow>
          )}

          {occurrence.externalLink && (
            <DetailRow icon={<ExternalLink size={16} />} label={t("calendar.detail.link")}>
              <a
                href={occurrence.externalLink}
                target="_blank"
                rel="noopener noreferrer"
                style={{ color: "var(--accent-purple)", wordBreak: "break-all" }}
              >
                {occurrence.externalLink}
              </a>
            </DetailRow>
          )}

          {occurrence.description && (
            <DetailRow label={t("calendar.detail.description")}>
              <span style={{ whiteSpace: "pre-wrap" }}>{occurrence.description}</span>
            </DetailRow>
          )}

          {!isMeeting && occurrence.meetingId && (
            <DetailRow icon={<Video size={16} />} label={t("calendar.detail.linkedMeeting")}>
              {t("calendar.detail.linkedMeetingYes")}
            </DetailRow>
          )}
        </div>
      </div>

      <div style={{ padding: "var(--space-md) var(--space-xl) var(--space-xl)" }}>
        {/* This modal can carry up to 4 footer actions (close/join/delete/edit) —
            more than the 2-button precedent in ConfirmDialog/CreateMeetingModal —
            so unlike those, the group needs to be allowed to wrap onto a second
            row at narrow widths instead of overflowing the rounded modal card.
            `w-full` makes the group span the available (padded) width so
            `justify-end` actually right-aligns each wrapped row, and
            `flex-wrap` overrides the toolbar variant's default `flex-nowrap`. */}
        <ButtonGroup
          variant="toolbar"
          size="sm"
          items={footerActions}
          className="w-full flex-wrap justify-end"
        />
      </div>
    </Modal>
  );
}

function DetailRow({
  icon,
  label,
  children,
}: {
  icon?: React.ReactNode;
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div style={{ display: "flex", gap: 10, alignItems: "flex-start" }}>
      <div
        style={{
          width: 16,
          height: 20,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          color: "var(--text-tertiary)",
          flexShrink: 0,
        }}
      >
        {icon}
      </div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <Typography as="div" variant="overline" tone="tertiary" style={{ marginBottom: 2 }}>
          {label}
        </Typography>
        <Typography as="div" variant="bodySm" tone="secondary">
          {children}
        </Typography>
      </div>
    </div>
  );
}
