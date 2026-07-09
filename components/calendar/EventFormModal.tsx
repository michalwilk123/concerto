"use client";

import { useEffect, useMemo, useState } from "react";
import { ButtonGroup, type ButtonGroupItem } from "@/components/ui/button-group";
import { Field } from "@/components/ui/field";
import { Modal } from "@/components/ui/modal";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { TextInput } from "@/components/ui/text-input";
import { Typography } from "@/components/ui/typography";
import { useTranslation } from "@/hooks/useTranslation";
import { meetingsApi } from "@/lib/api-client";
import type { Meeting } from "@/types/meeting";
import { calendarApi } from "./calendar-api";
import {
  buildSimpleWeeklyRRule,
  isSimpleWeeklyRecurrence,
  parseRRuleString,
  weekdayLongNameForDateInput,
} from "./rrule-builder";
import type { CalendarOccurrence, EditScope } from "./types";
import {
  getBrowserTimeZone,
  partsToDateInput,
  partsToTimeInput,
  utcToZonedParts,
  zonedWallTimeToUtc,
} from "./tz-utils";

// Sentinel Select value for "no linked meeting" — Radix Select reserves the
// empty string internally, so a non-empty placeholder is required.
const NO_MEETING_VALUE = "__none__";

// Backend still keeps the `type` column (see lib/services/calendar-service.ts's
// EVENT_TYPES) and POST /api/events requires a valid one — the simplified UI
// no longer exposes a way to choose it, so every new event is created as
// "other". Existing events keep whatever type they already have (PATCH omits
// the field entirely — see the update payload below).
const DEFAULT_EVENT_TYPE = "other";

const textareaStyle: React.CSSProperties = {
  padding: "10px 12px",
  borderRadius: "var(--radius-md)",
  background: "var(--bg-tertiary)",
  color: "var(--text-primary)",
  border: "1px solid var(--border-default)",
  fontSize: "0.875rem",
  fontFamily: "inherit",
  resize: "vertical",
  minHeight: 72,
  width: "100%",
};

const addDescriptionButtonStyle: React.CSSProperties = {
  background: "none",
  border: "none",
  padding: "4px 0",
  margin: 0,
  color: "var(--text-tertiary)",
  fontSize: "0.875rem",
  textAlign: "left",
  cursor: "pointer",
  width: "fit-content",
};

/** The simplified (Google-Meet-style) recurrence choice. "custom" is never
 *  user-selectable — it only ever appears as a prefilled value representing
 *  a legacy recurrence pattern (daily/monthly/multi-weekday/with an end
 *  condition) that the simplified UI can't express, and is preserved as-is
 *  (rrule omitted from the update payload) unless the user switches away to
 *  one of the two real options. */
type RecurrenceMode = "none" | "weekly" | "custom";

interface EventFormModalProps {
  open: boolean;
  onClose: () => void;
  groupId: string;
  isAdmin: boolean;
  mode: "create" | "edit";
  /** Ignored in create mode; defaults to "all" when editing a non-recurring event. */
  scope: EditScope;
  occurrence?: CalendarOccurrence | null;
  onSaved: () => void;
}

export function EventFormModal({
  open,
  onClose,
  groupId,
  isAdmin,
  mode,
  scope,
  occurrence,
  onSaved,
}: EventFormModalProps) {
  return (
    <Modal open={open} onClose={onClose} maxWidth={540}>
      {open ? (
        <EventFormContent
          key={`${mode}-${occurrence?.eventId ?? "new"}-${occurrence?.occurrenceStart ?? ""}-${scope}`}
          onClose={onClose}
          groupId={groupId}
          isAdmin={isAdmin}
          mode={mode}
          scope={scope}
          occurrence={occurrence ?? null}
          onSaved={onSaved}
        />
      ) : null}
    </Modal>
  );
}

function EventFormContent({
  onClose,
  groupId,
  isAdmin,
  mode,
  scope,
  occurrence,
  onSaved,
}: {
  onClose: () => void;
  groupId: string;
  isAdmin: boolean;
  mode: "create" | "edit";
  scope: EditScope;
  occurrence: CalendarOccurrence | null;
  onSaved: () => void;
}) {
  const { t } = useTranslation();

  const scopeThis = mode === "edit" && scope === "this";
  // Fields the backend cannot apply to a single occurrence exception (see
  // updateThis in lib/services/calendar-service.ts: only title/description/
  // location/start/end are overridable per-occurrence).
  const scopedFieldsDisabled = scopeThis;

  // Timezone is not user-choosable — always the browser-detected zone,
  // applied consistently to how the form both displays and submits
  // start/end times (even when editing an event originally created in a
  // different zone; this matches how the simplified UI presents everything
  // in the viewer's own local time, like Google Calendar's edit dialog).
  const browserTimezone = useMemo(() => getBrowserTimeZone(), []);

  const initial = useMemo(() => {
    if (occurrence) {
      const startParts = utcToZonedParts(new Date(occurrence.start), browserTimezone);
      const endParts = utcToZonedParts(new Date(occurrence.end), browserTimezone);
      return {
        startDate: partsToDateInput(startParts),
        startTime: partsToTimeInput(startParts),
        endDate: partsToDateInput(endParts),
        endTime: partsToTimeInput(endParts),
      };
    }
    const now = new Date();
    const startParts = utcToZonedParts(now, browserTimezone);
    const today = partsToDateInput(startParts);
    return { startDate: today, startTime: "12:00", endDate: today, endTime: "13:00" };
  }, [occurrence, browserTimezone]);

  const [title, setTitle] = useState(occurrence?.title ?? "");
  const [description, setDescription] = useState(occurrence?.description ?? "");
  const [descriptionExpanded, setDescriptionExpanded] = useState(Boolean(occurrence?.description));
  const [isAllDay, setIsAllDay] = useState(occurrence?.isAllDay ?? false);
  const [isGeneral, setIsGeneral] = useState(
    mode === "create" ? false : occurrence?.groupId === null,
  );
  const [meetingId, setMeetingId] = useState<string | null>(occurrence?.meetingId ?? null);
  const [meetings, setMeetings] = useState<Meeting[]>([]);
  const [meetingsLoading, setMeetingsLoading] = useState(false);
  const [startDate, setStartDate] = useState(initial.startDate);
  const [startTime, setStartTime] = useState(initial.startTime);
  const [endDate, setEndDate] = useState(initial.endDate);
  const [endTime, setEndTime] = useState(initial.endTime);
  // The feed (GET /api/calendar) only exposes `isRecurring`, never the raw
  // rrule string, so on mount (edit mode, scope 'following'/'all') we fetch
  // the full event via GET /api/events/[id] and classify its rrule to
  // pre-fill the recurrence select: an exact simple-weekly pattern becomes
  // "weekly"; anything else (or a failed fetch) becomes "custom" — see the
  // RecurrenceMode comment above for how "custom" is preserved on submit.
  const [recurrenceMode, setRecurrenceMode] = useState<RecurrenceMode>("none");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const showRecurrenceEditor = mode === "create" || scope === "following" || scope === "all";
  const showGeneralToggle = isAdmin && mode === "create";
  const shouldFetchRecurrence =
    mode === "edit" &&
    (scope === "following" || scope === "all") &&
    Boolean(occurrence?.isRecurring);

  // Runs once per mounted form instance (EventFormModal remounts this
  // component via a `key` covering mode/eventId/occurrenceStart/scope, so
  // `occurrence`/`occurrence.eventId` never change without a remount).
  // biome-ignore lint/correctness/useExhaustiveDependencies: occurrence is stable for the lifetime of this mounted instance (see comment above)
  useEffect(() => {
    if (!shouldFetchRecurrence || !occurrence) return;
    let cancelled = false;
    calendarApi
      .get(occurrence.eventId)
      .then((fullEvent) => {
        if (cancelled) return;
        const parsed = parseRRuleString(fullEvent.rrule);
        setRecurrenceMode(isSimpleWeeklyRecurrence(parsed) ? "weekly" : "custom");
      })
      .catch(() => {
        // Unknown pattern (fetch failed) — treated the same as a genuine
        // legacy custom pattern: shown as "Custom (kept)" and preserved via
        // the omit-on-submit mechanism unless the user switches away.
        if (!cancelled) setRecurrenceMode("custom");
      });
    return () => {
      cancelled = true;
    };
  }, [shouldFetchRecurrence]);

  // Loads the group's meetings for the optional "linked meeting" picker
  // (group events only — general events can never link a meeting; the
  // backend rejects it outright). Fetched once per mounted form instance
  // regardless of the general/group toggle so switching it doesn't refetch.
  useEffect(() => {
    let cancelled = false;
    setMeetingsLoading(true);
    meetingsApi
      .list(groupId)
      .then((list) => {
        if (!cancelled) setMeetings(list);
      })
      .catch(() => {
        // Non-critical — the picker just stays empty; the rest of the form
        // still works and existing links are preserved untouched.
      })
      .finally(() => {
        if (!cancelled) setMeetingsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [groupId]);

  function buildStartEnd(): { start: string; end: string } {
    if (isAllDay) {
      return { start: startDate, end: endDate };
    }
    const [sy, sm, sd] = startDate.split("-").map(Number);
    const [sh, smin] = startTime.split(":").map(Number);
    const [ey, em, ed] = endDate.split("-").map(Number);
    const [eh, emin] = endTime.split(":").map(Number);
    const startUtc = zonedWallTimeToUtc(sy, sm, sd, sh, smin, browserTimezone);
    const endUtc = zonedWallTimeToUtc(ey, em, ed, eh, emin, browserTimezone);
    return { start: startUtc.toISOString(), end: endUtc.toISOString() };
  }

  /** Explicit rrule for "none"/"weekly" — never used directly for "custom"
   *  (see the omit-on-submit handling at each call site below). */
  function computeExplicitRRule(): string | null {
    return recurrenceMode === "weekly" ? buildSimpleWeeklyRRule(startDate) : null;
  }

  async function handleSubmit() {
    if (!title.trim()) {
      setError(t("calendar.form.error.titleRequired"));
      return;
    }
    const { start, end } = buildStartEnd();
    if (new Date(end).getTime() < new Date(start).getTime()) {
      setError(t("calendar.form.error.endBeforeStart"));
      return;
    }

    setSaving(true);
    setError(null);
    try {
      if (mode === "create") {
        await calendarApi.create({
          title: title.trim(),
          description: description.trim() || null,
          type: DEFAULT_EVENT_TYPE,
          groupId: isGeneral ? null : groupId,
          isAllDay,
          start,
          end,
          timezone: browserTimezone,
          rrule: computeExplicitRRule(),
          // No location input in the simplified form — omitted (not sent as
          // null) so a create request simply never sets one, same treatment
          // as externalLink below.
          externalLink: null,
          // General events can never link a meeting (backend rejects it).
          meetingId: isGeneral ? null : meetingId,
        });
      } else if (occurrence) {
        if (scope === "this") {
          await calendarApi.update(occurrence.eventId, "this", occurrence.occurrenceStart, {
            title: title.trim(),
            description: description.trim() || null,
            start,
            end,
          });
        } else {
          await calendarApi.update(
            occurrence.eventId,
            scope,
            scope === "following" ? occurrence.occurrenceStart : undefined,
            {
              title: title.trim(),
              description: description.trim() || null,
              isAllDay,
              start,
              end,
              timezone: browserTimezone,
              // Omitted (not just null) only while the recurrence pattern is
              // still an unresolved "custom" — see the RecurrenceMode
              // comment above — so JSON.stringify drops the key and the
              // event's existing recurrence pattern is left untouched.
              rrule: recurrenceMode === "custom" ? undefined : computeExplicitRRule(),
              meetingId: isGeneral ? null : meetingId,
            },
          );
        }
      }
      onSaved();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : t("calendar.form.error.generic"));
    } finally {
      setSaving(false);
    }
  }

  const actions: ButtonGroupItem[] = [
    { id: "cancel", label: t("calendar.form.cancel"), onClick: onClose },
    {
      id: "submit",
      label: saving ? t("calendar.form.saving") : t("calendar.form.save"),
      tone: "primary",
      loading: saving,
      disabled: !title.trim(),
      onClick: handleSubmit,
    },
  ];

  return (
    <div style={{ display: "flex", flexDirection: "column", maxHeight: "85vh" }}>
      <div style={{ padding: "24px 24px 0" }}>
        <Typography as="h2" variant="titleMd" style={{ margin: "0 0 16px 0" }}>
          {mode === "create" ? t("calendar.form.createTitle") : t("calendar.form.editTitle")}
        </Typography>

        {scopeThis && (
          <div
            style={{
              padding: "8px 12px",
              marginBottom: 16,
              background: "color-mix(in srgb, var(--accent-purple) 10%, transparent)",
              border: "1px solid var(--border-default)",
              borderRadius: "var(--radius-md)",
              color: "var(--text-secondary)",
              fontSize: "0.78rem",
            }}
          >
            {t("calendar.form.scopeNotice")}
          </div>
        )}

        {error && (
          <div
            style={{
              padding: "8px 12px",
              marginBottom: 16,
              background: "rgba(239,68,68,0.08)",
              border: "1px solid rgba(239,68,68,0.2)",
              borderRadius: "var(--radius-md)",
              color: "#f87171",
              fontSize: "0.82rem",
            }}
          >
            {error}
          </div>
        )}
      </div>

      <div
        style={{
          padding: "0 24px",
          overflowY: "auto",
          flex: 1,
          display: "flex",
          flexDirection: "column",
          gap: 16,
        }}
      >
        <Field label={t("calendar.form.titleLabel")} required>
          <TextInput
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t("calendar.form.titlePlaceholder")}
            style={{ width: "100%" }}
          />
        </Field>

        <label
          htmlFor="calendar-event-allday"
          style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}
        >
          <input
            id="calendar-event-allday"
            type="checkbox"
            checked={isAllDay}
            disabled={scopedFieldsDisabled}
            onChange={(e) => setIsAllDay(e.target.checked)}
            style={{ width: 16, height: 16, cursor: "pointer" }}
          />
          <Typography as="span" variant="bodySm" tone="secondary">
            {t("calendar.form.allDayLabel")}
          </Typography>
        </label>

        <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
          <Field label={t("calendar.form.startLabel")} required style={{ flex: 1, minWidth: 200 }}>
            {isAllDay ? (
              <TextInput
                type="date"
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
                style={{ width: "100%" }}
              />
            ) : (
              <TextInput
                type="datetime-local"
                value={`${startDate}T${startTime}`}
                onChange={(e) => {
                  const [d, tm] = e.target.value.split("T");
                  if (d) setStartDate(d);
                  if (tm) setStartTime(tm.slice(0, 5));
                }}
                style={{ width: "100%" }}
              />
            )}
          </Field>
          <Field label={t("calendar.form.endLabel")} required style={{ flex: 1, minWidth: 200 }}>
            {isAllDay ? (
              <TextInput
                type="date"
                value={endDate}
                onChange={(e) => setEndDate(e.target.value)}
                style={{ width: "100%" }}
              />
            ) : (
              <TextInput
                type="datetime-local"
                value={`${endDate}T${endTime}`}
                onChange={(e) => {
                  const [d, tm] = e.target.value.split("T");
                  if (d) setEndDate(d);
                  if (tm) setEndTime(tm.slice(0, 5));
                }}
                style={{ width: "100%" }}
              />
            )}
          </Field>
        </div>

        {showRecurrenceEditor && (
          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <label
              htmlFor="calendar-event-recurrence"
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                cursor: recurrenceMode === "custom" ? "not-allowed" : "pointer",
              }}
            >
              <input
                id="calendar-event-recurrence"
                type="checkbox"
                checked={recurrenceMode === "weekly" || recurrenceMode === "custom"}
                disabled={recurrenceMode === "custom"}
                onChange={(e) => setRecurrenceMode(e.target.checked ? "weekly" : "none")}
                style={{
                  width: 16,
                  height: 16,
                  cursor: recurrenceMode === "custom" ? "not-allowed" : "pointer",
                }}
              />
              <Typography as="span" variant="bodySm" tone="secondary">
                {t("calendar.form.repeatsWeeklyOn", {
                  day: weekdayLongNameForDateInput(startDate),
                })}
              </Typography>
            </label>
            {recurrenceMode === "custom" && (
              <Typography as="span" variant="bodySm" tone="tertiary" style={{ marginLeft: 24 }}>
                {t("calendar.form.customRecurrenceKept")}
              </Typography>
            )}
          </div>
        )}

        {descriptionExpanded ? (
          <Field label={t("calendar.form.descriptionLabel")}>
            <textarea
              value={description ?? ""}
              onChange={(e) => setDescription(e.target.value)}
              style={textareaStyle}
            />
          </Field>
        ) : (
          <button
            type="button"
            onClick={() => setDescriptionExpanded(true)}
            style={addDescriptionButtonStyle}
          >
            {t("calendar.form.addDescription")}
          </button>
        )}

        {showGeneralToggle && (
          <label
            htmlFor="calendar-event-general"
            style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}
          >
            <input
              id="calendar-event-general"
              type="checkbox"
              checked={isGeneral}
              onChange={(e) => setIsGeneral(e.target.checked)}
              style={{ width: 16, height: 16, cursor: "pointer" }}
            />
            <Typography as="span" variant="bodySm" tone="secondary">
              {t("calendar.form.generalEventLabel")}
            </Typography>
          </label>
        )}

        {!isGeneral && (
          <Field label={t("calendar.form.meetingLabel")}>
            <Select
              value={meetingId ?? NO_MEETING_VALUE}
              disabled={scopedFieldsDisabled || meetingsLoading}
              onValueChange={(v) => setMeetingId(v === NO_MEETING_VALUE ? null : v)}
            >
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NO_MEETING_VALUE}>{t("calendar.form.meetingNone")}</SelectItem>
                {meetings.map((m) => (
                  <SelectItem key={m.id} value={m.id}>
                    {m.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        )}
      </div>

      <div style={{ padding: "16px 24px 24px" }}>
        <ButtonGroup variant="toolbar" size="sm" items={actions} className="justify-end" />
      </div>
    </div>
  );
}
