"use client";

import { Plus } from "lucide-react";
import { DateTime } from "luxon";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ConfirmDialog from "@/components/ConfirmDialog";
import { Button } from "@/components/ui/button";
import { ButtonGroup, type ButtonGroupItem } from "@/components/ui/button-group";
import { HelpTip } from "@/components/ui/tooltip";
import { Typography } from "@/components/ui/typography";
import { useTranslation } from "@/hooks/useTranslation";
import type { Group } from "@/types/group";
import { calendarApi } from "./calendar-api";
import { firstDayOfWeek, intlLocale } from "./calendar-locale";
import { EditScopeDialog } from "./EditScopeDialog";
import { EventDetailModal } from "./EventDetailModal";
import { EventFormModal } from "./EventFormModal";
import { getMonthGridDays, MonthGrid } from "./MonthGrid";
import type { CalendarOccurrence, EditScope } from "./types";

interface CalendarPanelProps {
  groupId: string;
  /** Groups where the viewer may create/edit/delete events. */
  manageableGroups: Group[];
}

interface FormState {
  open: boolean;
  mode: "create" | "edit";
  scope: EditScope;
  occurrence: CalendarOccurrence | null;
  /** Prefilled date/time for a day-click or weekday-header-click create
   *  (mode "create" only, ignored otherwise). `initialRepeatsWeekly` is set
   *  by the weekday-header click to pre-check the "Repeats weekly" box. */
  prefill: { date: string; time: string; initialRepeatsWeekly?: boolean } | null;
}

interface ScopeDialogState {
  open: boolean;
  purpose: "edit" | "delete";
  occurrence: CalendarOccurrence | null;
}

const DEFAULT_FORM_STATE: FormState = {
  open: false,
  mode: "create",
  scope: "all",
  occurrence: null,
  prefill: null,
};

export function CalendarPanel({ groupId, manageableGroups }: CalendarPanelProps) {
  const { t, currentLanguage } = useTranslation();
  const firstDay = useMemo(() => firstDayOfWeek(currentLanguage), [currentLanguage]);

  const [visibleMonth, setVisibleMonth] = useState(() => DateTime.local().startOf("month"));
  const [occurrences, setOccurrences] = useState<CalendarOccurrence[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [detailOccurrence, setDetailOccurrence] = useState<CalendarOccurrence | null>(null);
  const [formState, setFormState] = useState<FormState>(DEFAULT_FORM_STATE);
  const [scopeDialog, setScopeDialog] = useState<ScopeDialogState>({
    open: false,
    purpose: "edit",
    occurrence: null,
  });
  const [deleteConfirmOccurrence, setDeleteConfirmOccurrence] = useState<CalendarOccurrence | null>(
    null,
  );

  const rangeRef = useRef<{ from: Date; to: Date } | null>(null);
  const requestIdRef = useRef(0);
  const manageableGroupIds = useMemo(
    () => new Set(manageableGroups.map((group) => group.id)),
    [manageableGroups],
  );
  const canCreate = manageableGroups.length > 0;

  // The padded 6-week grid range (adjacent-month days included) — the feed
  // is fetched for exactly this window so every rendered day has its events.
  const gridDays = useMemo(
    () => getMonthGridDays(visibleMonth, firstDay),
    [visibleMonth, firstDay],
  );
  const rangeFrom = gridDays[0].startOf("day");
  const rangeTo = gridDays[gridDays.length - 1].endOf("day");

  const fetchRange = useCallback(
    (from: Date, to: Date) => {
      const requestId = ++requestIdRef.current;
      rangeRef.current = { from, to };
      setLoading(true);
      setLoadError(null);
      calendarApi
        .fetchFeed(from, to)
        .then((nextOccurrences) => {
          if (requestId === requestIdRef.current) setOccurrences(nextOccurrences);
        })
        .catch((e) => {
          if (requestId === requestIdRef.current) {
            setLoadError(e instanceof Error ? e.message : t("calendar.loadFailed"));
          }
        })
        .finally(() => {
          if (requestId === requestIdRef.current) setLoading(false);
        });
    },
    [t],
  );

  const refetch = useCallback(() => {
    const range = rangeRef.current;
    if (range) fetchRange(range.from, range.to);
  }, [fetchRange]);

  // Re-fetches whenever the visible month (-> grid range) changes. Keyed off
  // the millisecond values (not the DateTime objects,
  // which are recreated every render) so this doesn't re-run needlessly.
  // biome-ignore lint/correctness/useExhaustiveDependencies: rangeFrom/rangeTo are derived from visibleMonth/firstDay every render — their millis (already in the dep array) are the real trigger
  useEffect(() => {
    fetchRange(rangeFrom.toJSDate(), rangeTo.toJSDate());
  }, [fetchRange, rangeFrom.toMillis(), rangeTo.toMillis()]);

  const canManageOccurrence = useCallback(
    (occ: CalendarOccurrence) => occ.source !== "meeting" && manageableGroupIds.has(occ.groupId),
    [manageableGroupIds],
  );

  const openCreate = () => setFormState({ ...DEFAULT_FORM_STATE, open: true });

  const openCreateFromDay = (day: DateTime) => {
    if (!canCreate) return;
    setFormState({
      ...DEFAULT_FORM_STATE,
      open: true,
      prefill: { date: day.toFormat("yyyy-MM-dd"), time: "12:00" },
    });
  };

  // First date within the visible month that falls on `jsWeekday`
  // (0=Sun..6=Sat) — same "luxon weekday -> JS Sun=0..Sat=6" conversion as
  // getMonthGridDays above.
  const firstWeekdayOfVisibleMonth = (jsWeekday: number): DateTime => {
    const monthStart = visibleMonth.startOf("month");
    const monthStartJsWeekday = monthStart.weekday % 7;
    const diff = (jsWeekday - monthStartJsWeekday + 7) % 7;
    return monthStart.plus({ days: diff });
  };

  const openCreateFromWeekdayHeader = (jsWeekday: number) => {
    if (!canCreate) return;
    const day = firstWeekdayOfVisibleMonth(jsWeekday);
    setFormState({
      ...DEFAULT_FORM_STATE,
      open: true,
      prefill: { date: day.toFormat("yyyy-MM-dd"), time: "12:00", initialRepeatsWeekly: true },
    });
  };

  const openEdit = (occ: CalendarOccurrence) => {
    setDetailOccurrence(null);
    if (occ.isRecurring) {
      setScopeDialog({ open: true, purpose: "edit", occurrence: occ });
    } else {
      setFormState({ open: true, mode: "edit", scope: "all", occurrence: occ, prefill: null });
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
      setFormState({ open: true, mode: "edit", scope, occurrence: occ, prefill: null });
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

  const goPrev = () => setVisibleMonth((m) => m.minus({ months: 1 }));
  const goNext = () => setVisibleMonth((m) => m.plus({ months: 1 }));
  const goCurrent = () => setVisibleMonth(DateTime.local().startOf("month"));
  const isCurrentMonth = visibleMonth.hasSame(DateTime.local(), "month");

  const navItems: ButtonGroupItem[] = [
    { id: "prev", label: t("calendar.nav.previous"), onClick: goPrev },
    {
      id: "current",
      label: t("calendar.nav.current"),
      onClick: goCurrent,
      disabled: isCurrentMonth,
    },
    { id: "next", label: t("calendar.nav.next"), onClick: goNext },
  ];

  const monthLabel = useMemo(
    () =>
      new Intl.DateTimeFormat(intlLocale(currentLanguage), {
        month: "long",
        year: "numeric",
      }).format(visibleMonth.toJSDate()),
    [currentLanguage, visibleMonth],
  );

  return (
    <div>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          flexWrap: "wrap",
          marginBottom: 16,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <Typography as="h2" variant="titleMd" style={{ margin: 0 }}>
            {t("calendar.title")}
          </Typography>
          <Typography variant="bodySm" tone="secondary" style={{ margin: 0 }}>
            {monthLabel}
          </Typography>
          <HelpTip label={t("calendar.help.label")} content={t("calendar.help.content")} />
        </div>
        {canCreate && (
          <Button variant="primary" size="sm" iconStart={<Plus size={16} />} onClick={openCreate}>
            {t("calendar.createButton")}
          </Button>
        )}
      </div>

      {loadError && (
        <div
          style={{
            padding: "8px 12px",
            marginBottom: 12,
            background: "var(--status-error-bg)",
            border: "1px solid var(--status-error-border)",
            borderRadius: "var(--radius-md)",
            color: "var(--status-error-fg)",
            fontSize: "0.82rem",
          }}
        >
          {loadError}
        </div>
      )}

      <div style={{ opacity: loading ? 0.6 : 1, transition: "opacity 0.15s" }}>
        <MonthGrid
          visibleMonth={visibleMonth}
          occurrences={occurrences}
          isPrivileged={canCreate}
          locale={currentLanguage}
          firstDay={firstDay}
          onDayClick={openCreateFromDay}
          onWeekdayHeaderClick={openCreateFromWeekdayHeader}
          onEventClick={setDetailOccurrence}
        />
      </div>

      <div style={{ marginTop: 12 }}>
        <ButtonGroup variant="toolbar" size="sm" items={navItems} />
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
        groupId={formState.occurrence?.groupId ?? groupId}
        manageableGroups={manageableGroups}
        mode={formState.mode}
        scope={formState.scope}
        occurrence={formState.occurrence}
        prefill={formState.prefill}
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
