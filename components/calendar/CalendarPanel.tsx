"use client";

import type { DatesSetArg, EventClickArg, EventInput } from "@fullcalendar/core";
import dayGridPlugin from "@fullcalendar/daygrid";
import listPlugin from "@fullcalendar/list";
import FullCalendar from "@fullcalendar/react";
import timeGridPlugin from "@fullcalendar/timegrid";
import { ChevronLeft, ChevronRight, Plus } from "lucide-react";
import { DateTime } from "luxon";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ConfirmDialog from "@/components/ConfirmDialog";
import { Button } from "@/components/ui/button";
import { ButtonGroup, type ButtonGroupItem } from "@/components/ui/button-group";
import { IconButton } from "@/components/ui/icon-button";
import { Typography } from "@/components/ui/typography";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useTranslation } from "@/hooks/useTranslation";
import { calendarApi } from "./calendar-api";
import { colorForSource } from "./calendar-colors";
import { fullCalendarFirstDay, fullCalendarLocale } from "./calendar-locale";
import { EditScopeDialog } from "./EditScopeDialog";
import { EventDetailModal } from "./EventDetailModal";
import { EventFormModal } from "./EventFormModal";
import type { CalendarOccurrence, EditScope } from "./types";

type ViewName = "dayGridMonth" | "timeGridWeek" | "timeGridDay" | "listWeek";

interface CalendarPanelProps {
  groupId: string;
  /** Teacher or admin of this group — may create/edit/delete calendar events. */
  isPrivileged: boolean;
  /** Global admin — may also toggle "general" (all-groups) events, and edit/delete them. */
  isAdmin: boolean;
}

interface FormState {
  open: boolean;
  mode: "create" | "edit";
  scope: EditScope;
  occurrence: CalendarOccurrence | null;
}

interface ScopeDialogState {
  open: boolean;
  purpose: "edit" | "delete";
  occurrence: CalendarOccurrence | null;
}

// FullCalendar's own CSS custom properties — pointing them at the app's design
// tokens (app/globals.css) makes the grid/toolbar/list read as native instead
// of shipping FullCalendar's default light theme. The built-in header toolbar
// is disabled entirely (headerToolbar={false} below) in favor of the app's
// own ButtonGroup, so no button-specific overrides are needed here.
const fullCalendarThemeVars: React.CSSProperties = {
  ["--fc-border-color" as string]: "var(--border-subtle)",
  ["--fc-page-bg-color" as string]: "transparent",
  ["--fc-neutral-bg-color" as string]: "var(--bg-tertiary)",
  ["--fc-list-event-hover-bg-color" as string]: "var(--bg-tertiary)",
  ["--fc-today-bg-color" as string]: "color-mix(in srgb, var(--accent-purple) 8%, transparent)",
  ["--fc-event-text-color" as string]: "#ffffff",
  ["--fc-small-font-size" as string]: "0.78rem",
  color: "var(--text-primary)",
};

export function CalendarPanel({ groupId, isPrivileged, isAdmin }: CalendarPanelProps) {
  const { t, currentLanguage } = useTranslation();
  const isMobile = useIsMobile();
  const fcLocale = useMemo(() => fullCalendarLocale(currentLanguage), [currentLanguage]);
  const fcFirstDay = useMemo(() => fullCalendarFirstDay(currentLanguage), [currentLanguage]);
  const calendarRef = useRef<FullCalendar>(null);
  const rangeRef = useRef<{ from: Date; to: Date } | null>(null);
  const appliedMobileDefault = useRef(false);

  const [view, setView] = useState<ViewName>("dayGridMonth");
  const [occurrences, setOccurrences] = useState<CalendarOccurrence[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [rangeLabel, setRangeLabel] = useState("");

  const [detailOccurrence, setDetailOccurrence] = useState<CalendarOccurrence | null>(null);
  const [formState, setFormState] = useState<FormState>({
    open: false,
    mode: "create",
    scope: "all",
    occurrence: null,
  });
  const [scopeDialog, setScopeDialog] = useState<ScopeDialogState>({
    open: false,
    purpose: "edit",
    occurrence: null,
  });
  const [deleteConfirmOccurrence, setDeleteConfirmOccurrence] = useState<CalendarOccurrence | null>(
    null,
  );

  // On first load, narrow viewports default to the list view (a month grid
  // doesn't fit usefully on a phone). Only applied once so it doesn't fight a
  // manual view switch made afterwards.
  useEffect(() => {
    if (isMobile && !appliedMobileDefault.current) {
      appliedMobileDefault.current = true;
      setView("listWeek");
      calendarRef.current?.getApi().changeView("listWeek");
    }
  }, [isMobile]);

  const fetchRange = useCallback(
    (from: Date, to: Date) => {
      rangeRef.current = { from, to };
      setLoading(true);
      setLoadError(null);
      calendarApi
        .fetchFeed(groupId, from, to)
        .then(setOccurrences)
        .catch((e) => setLoadError(e instanceof Error ? e.message : t("calendar.loadFailed")))
        .finally(() => setLoading(false));
    },
    [groupId, t],
  );

  const refetch = useCallback(() => {
    const range = rangeRef.current;
    if (range) fetchRange(range.from, range.to);
  }, [fetchRange]);

  const handleDatesSet = useCallback(
    (arg: DatesSetArg) => {
      setRangeLabel(arg.view.title);
      fetchRange(arg.start, arg.end);
    },
    [fetchRange],
  );

  const events: EventInput[] = useMemo(
    () =>
      occurrences.map((occ) => {
        // FullCalendar's default timeZone is 'local' (the viewer's browser tz),
        // so a raw UTC instant passed as `start`/`end` for an all-day occurrence
        // would land on the wrong calendar day for a viewer in a different tz
        // than the event's own timezone. Instead, compute date-only
        // ("YYYY-MM-DD") strings in the EVENT's own timezone — FC treats
        // date-only strings as tz-independent calendar days, so every viewer
        // sees the same day regardless of their local tz. `end` stays
        // exclusive: the backend already stores all-day `endAt` as exclusive
        // midnight in the event's timezone, so its date component here is
        // already the correct exclusive FC end.
        const zone = occ.timezone ?? "UTC";
        const start = occ.isAllDay
          ? DateTime.fromISO(occ.start, { zone }).toFormat("yyyy-MM-dd")
          : occ.start;
        const end = occ.isAllDay
          ? DateTime.fromISO(occ.end, { zone }).toFormat("yyyy-MM-dd")
          : occ.end;
        return {
          id: `${occ.eventId}::${occ.occurrenceStart}`,
          title: occ.title,
          start,
          end,
          allDay: occ.isAllDay,
          backgroundColor: colorForSource(occ.source),
          borderColor: colorForSource(occ.source),
          textColor: "#ffffff",
          extendedProps: { occurrence: occ },
        };
      }),
    [occurrences],
  );

  const handleEventClick = useCallback((arg: EventClickArg) => {
    setDetailOccurrence(arg.event.extendedProps.occurrence as CalendarOccurrence);
  }, []);

  const canManageOccurrence = useCallback(
    (occ: CalendarOccurrence) => {
      if (!isPrivileged || occ.source === "meeting") return false;
      // General (all-groups) events require a global admin to edit/delete,
      // mirroring app/api/events/[id]/route.ts's requireEventWriteAccess.
      if (occ.groupId === null) return isAdmin;
      return true;
    },
    [isPrivileged, isAdmin],
  );

  const openCreate = () =>
    setFormState({ open: true, mode: "create", scope: "all", occurrence: null });

  const openEdit = (occ: CalendarOccurrence) => {
    setDetailOccurrence(null);
    if (occ.isRecurring) {
      setScopeDialog({ open: true, purpose: "edit", occurrence: occ });
    } else {
      setFormState({ open: true, mode: "edit", scope: "all", occurrence: occ });
    }
  };

  const openDelete = (occ: CalendarOccurrence) => {
    setDetailOccurrence(null);
    if (occ.isRecurring) {
      setScopeDialog({ open: true, purpose: "delete", occurrence: occ });
    } else {
      setDeleteConfirmOccurrence(occ);
    }
  };

  const closeScopeDialog = () => setScopeDialog({ open: false, purpose: "edit", occurrence: null });

  const handleScopeResolved = async (scope: EditScope) => {
    const { occurrence: occ, purpose } = scopeDialog;
    closeScopeDialog();
    if (!occ) return;
    if (purpose === "edit") {
      setFormState({ open: true, mode: "edit", scope, occurrence: occ });
      return;
    }
    try {
      await calendarApi.remove(occ.eventId, scope, occ.occurrenceStart);
      refetch();
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : t("calendar.delete.failed"));
    }
  };

  const handleNonRecurringDelete = async () => {
    const occ = deleteConfirmOccurrence;
    setDeleteConfirmOccurrence(null);
    if (!occ) return;
    try {
      await calendarApi.remove(occ.eventId, "all", undefined);
      refetch();
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : t("calendar.delete.failed"));
    }
  };

  const changeView = (id: string) => {
    setView(id as ViewName);
    calendarRef.current?.getApi().changeView(id);
  };

  const viewItems: ButtonGroupItem[] = [
    { id: "dayGridMonth", label: t("calendar.viewMonth") },
    { id: "timeGridWeek", label: t("calendar.viewWeek") },
    { id: "timeGridDay", label: t("calendar.viewDay") },
    { id: "listWeek", label: t("calendar.viewList") },
  ];

  return (
    <div>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          flexWrap: "wrap",
          marginBottom: 12,
        }}
      >
        <Typography as="h2" variant="titleMd">
          {t("calendar.title")}
        </Typography>
        {isPrivileged && (
          <Button variant="primary" size="sm" iconStart={<Plus size={16} />} onClick={openCreate}>
            {t("calendar.createButton")}
          </Button>
        )}
      </div>

      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          flexWrap: "wrap",
          marginBottom: 12,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <IconButton
            aria-label={t("calendar.prev")}
            size="sm"
            variant="square"
            onClick={() => calendarRef.current?.getApi().prev()}
          >
            <ChevronLeft size={16} />
          </IconButton>
          <IconButton
            aria-label={t("calendar.next")}
            size="sm"
            variant="square"
            onClick={() => calendarRef.current?.getApi().next()}
          >
            <ChevronRight size={16} />
          </IconButton>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => calendarRef.current?.getApi().today()}
          >
            {t("calendar.today")}
          </Button>
          <Typography variant="bodySm" tone="secondary" style={{ marginLeft: 4 }}>
            {rangeLabel}
          </Typography>
        </div>

        <ButtonGroup
          variant="segmented"
          size="sm"
          items={viewItems}
          activeId={view}
          onSelect={changeView}
        />
      </div>

      {loadError && (
        <div
          style={{
            padding: "8px 12px",
            marginBottom: 12,
            background: "rgba(239,68,68,0.08)",
            border: "1px solid rgba(239,68,68,0.2)",
            borderRadius: "var(--radius-md)",
            color: "#f87171",
            fontSize: "0.82rem",
          }}
        >
          {loadError}
        </div>
      )}

      <div
        style={{
          ...fullCalendarThemeVars,
          height: isMobile ? 600 : 720,
          opacity: loading ? 0.6 : 1,
          transition: "opacity 0.15s",
        }}
      >
        <FullCalendar
          ref={calendarRef}
          plugins={[dayGridPlugin, timeGridPlugin, listPlugin]}
          initialView={view}
          headerToolbar={false}
          height="100%"
          locale={fcLocale}
          firstDay={fcFirstDay}
          events={events}
          eventClick={handleEventClick}
          datesSet={handleDatesSet}
          noEventsText={t("calendar.noEventsInRange")}
          dayMaxEvents={3}
        />
      </div>

      <EventDetailModal
        occurrence={detailOccurrence}
        onClose={() => setDetailOccurrence(null)}
        canManage={detailOccurrence ? canManageOccurrence(detailOccurrence) : false}
        onEdit={openEdit}
        onDelete={openDelete}
      />

      <EventFormModal
        open={formState.open}
        onClose={() => setFormState((prev) => ({ ...prev, open: false }))}
        groupId={groupId}
        isAdmin={isAdmin}
        mode={formState.mode}
        scope={formState.scope}
        occurrence={formState.occurrence}
        onSaved={refetch}
      />

      <EditScopeDialog
        open={scopeDialog.open}
        purpose={scopeDialog.purpose}
        onResolve={handleScopeResolved}
        onCancel={closeScopeDialog}
      />

      <ConfirmDialog
        open={Boolean(deleteConfirmOccurrence)}
        title={t("calendar.delete.confirmTitle")}
        message={t("calendar.delete.confirmMessage")}
        onConfirm={handleNonRecurringDelete}
        onCancel={() => setDeleteConfirmOccurrence(null)}
      />
    </div>
  );
}
