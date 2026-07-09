"use client";

import { CalendarDays, ExternalLink, MapPin, Video } from "lucide-react";
import { DateTime } from "luxon";
import { Badge } from "@/components/ui/badge";
import { ButtonGroup, type ButtonGroupItem } from "@/components/ui/button-group";
import { Modal } from "@/components/ui/modal";
import { Typography } from "@/components/ui/typography";
import { useTranslation } from "@/hooks/useTranslation";
import { useRouter } from "@/i18n/navigation";
import { colorForSource } from "./calendar-colors";
import type { CalendarOccurrence } from "./types";

interface EventDetailModalProps {
  occurrence: CalendarOccurrence | null;
  onClose: () => void;
  canManage: boolean;
  onEdit: (occurrence: CalendarOccurrence) => void;
  onDelete: (occurrence: CalendarOccurrence) => void;
}

function formatDateRange(occurrence: CalendarOccurrence): string {
  const start = new Date(occurrence.start);
  const end = new Date(occurrence.end);

  if (occurrence.isAllDay) {
    // All-day dates must be read in the EVENT's own timezone, not converted
    // to the viewer's local instant — a raw UTC-instant -> local-Date
    // conversion can shift the displayed day for a viewer in a different
    // timezone than the event (same class of bug as the FullCalendar grid
    // rendering fix; see CalendarPanel.tsx). Backend all-day convention:
    // endAt is EXCLUSIVE midnight (in the event's tz) — subtract a moment to
    // get the last inclusive day for display.
    const zone = occurrence.timezone ?? "UTC";
    const startZoned = DateTime.fromISO(occurrence.start, { zone });
    const endZoned = DateTime.fromISO(occurrence.end, { zone }).minus({ milliseconds: 1 });
    const startStr = startZoned.toFormat("dd LLL yyyy");
    const endStr = endZoned.toFormat("dd LLL yyyy");
    return startStr === endStr ? startStr : `${startStr} – ${endStr}`;
  }

  const sameDay = start.toDateString() === end.toDateString();
  const dateFmt: Intl.DateTimeFormatOptions = { year: "numeric", month: "short", day: "numeric" };
  const timeFmt: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit" };

  if (sameDay) {
    return `${start.toLocaleDateString(undefined, dateFmt)}, ${start.toLocaleTimeString(undefined, timeFmt)} – ${end.toLocaleTimeString(undefined, timeFmt)}`;
  }
  return `${start.toLocaleDateString(undefined, dateFmt)} ${start.toLocaleTimeString(undefined, timeFmt)} – ${end.toLocaleDateString(undefined, dateFmt)} ${end.toLocaleTimeString(undefined, timeFmt)}`;
}

function sourceLabel(occurrence: CalendarOccurrence, t: (key: string) => string): string {
  if (occurrence.source === "group_event") return t("calendar.source.groupEvent");
  if (occurrence.source === "general_event") return t("calendar.source.generalEvent");
  return t("calendar.source.meeting");
}

function accessPolicyLabel(policy: string, t: (key: string) => string): string {
  if (policy === "link") return t("meetings.visibilityAnyone");
  if (policy === "assigned") return t("meetings.visibilityAssigned");
  return t("meetings.visibilityGroup");
}

function entryPolicyLabel(policy: string, t: (key: string) => string): string {
  if (policy === "at_start") return t("calendar.entryPolicy.atStart");
  if (policy === "anytime") return t("calendar.entryPolicy.anytime");
  return t("calendar.entryPolicy.afterHost");
}

export function EventDetailModal({
  occurrence,
  onClose,
  canManage,
  onEdit,
  onDelete,
}: EventDetailModalProps) {
  const { t } = useTranslation();
  const router = useRouter();

  if (!occurrence) return null;

  const isMeeting = occurrence.source === "meeting";
  const color = colorForSource(occurrence.source);

  const footerActions: ButtonGroupItem[] = [
    { id: "close", label: t("calendar.detail.close"), onClick: onClose },
  ];
  // A meeting join link applies both to meeting-source occurrences (the
  // occurrence IS a scheduled meeting) and to group_event/general_event
  // occurrences that have an optional linked meeting (occurrence.meetingId
  // set) — the feed already carries meetingId for both cases (see
  // lib/services/calendar-service.ts's Occurrence.meetingId and
  // app/api/calendar/route.ts's meeting-source mapping).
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
        <div style={{ display: "flex", alignItems: "flex-start", gap: 10, marginBottom: 10 }}>
          <span
            aria-hidden
            style={{
              width: 10,
              height: 10,
              borderRadius: 999,
              background: color,
              marginTop: 6,
              flexShrink: 0,
            }}
          />
          <Typography as="h2" variant="titleMd" style={{ margin: 0, flex: 1, minWidth: 0 }}>
            {occurrence.title}
          </Typography>
        </div>

        <div style={{ display: "flex", gap: 8, marginBottom: 16 }}>
          <Badge label={sourceLabel(occurrence, t)} color={color} />
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <DetailRow icon={<CalendarDays size={16} />} label={t("calendar.detail.date")}>
            {formatDateRange(occurrence)}
          </DetailRow>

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

          {isMeeting && (
            <>
              {occurrence.accessPolicy && (
                <DetailRow icon={<Video size={16} />} label={t("calendar.detail.access")}>
                  {accessPolicyLabel(occurrence.accessPolicy, t)}
                </DetailRow>
              )}
              {occurrence.entryPolicy && (
                <DetailRow label={t("calendar.detail.entry")}>
                  {entryPolicyLabel(occurrence.entryPolicy, t)}
                </DetailRow>
              )}
              {occurrence.requiresApproval !== undefined && (
                <DetailRow label={t("calendar.detail.approval")}>
                  {occurrence.requiresApproval
                    ? t("meetings.approvalYes")
                    : t("meetings.approvalNo")}
                </DetailRow>
              )}
            </>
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
