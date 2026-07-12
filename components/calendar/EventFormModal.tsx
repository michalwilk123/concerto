"use client";

import { useEffect, useMemo, useState } from "react";
import { ButtonGroup, type ButtonGroupItem } from "@/components/ui/button-group";
import { DatePickerField } from "@/components/ui/date-picker-field";
import { DateTimePickerField } from "@/components/ui/date-time-picker-field";
import { DurationPicker } from "@/components/ui/duration-picker";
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
import { HelpTip } from "@/components/ui/tooltip";
import { Typography } from "@/components/ui/typography";
import { useTranslation } from "@/hooks/useTranslation";
import { meetingsApi } from "@/lib/api-client";
import type { Group } from "@/types/group";
import type { Meeting } from "@/types/meeting";
import { calendarApi } from "./calendar-api";
import {
  DEFAULT_EVENT_COLOR,
  EVENT_COLOR_KEYS,
  EVENT_COLORS,
  type EventColorKey,
} from "./event-colors";
import {
  buildSimpleWeeklyRRule,
  isSimpleWeeklyRecurrence,
  parseRRuleString,
  weekdayCodeForDateInput,
  weekdayLongNameForDateInput,
  weekdayNumberForDateInput,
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

const fieldLabelWithHelpStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 6,
};

/** The simplified (Google-Meet-style) recurrence choice, driven by a single
 *  "Repeats weekly on <weekday>" checkbox. "custom" is never user-selectable
 *  — it only ever appears as a prefilled value representing a legacy
 *  recurrence pattern (daily/monthly/multi-weekday/COUNT-based end) that the
 *  simplified UI can't express. It renders the checkbox checked with a muted
 *  "(custom repeat pattern kept)" note, and is preserved as-is (rrule
 *  omitted from the update payload) unless the user unchecks it — which
 *  always drops straight to "none" (rrule: null), never back to "custom". */
type RecurrenceMode = "none" | "weekly" | "custom";

interface EventFormModalProps {
  open: boolean;
  onClose: () => void;
  groupId: string;
  manageableGroups: Group[];
  mode: "create" | "edit";
  /** Ignored in create mode; defaults to "all" when editing a non-recurring event. */
  scope: EditScope;
  occurrence?: CalendarOccurrence | null;
  /** Prefilled date/time for a day-click or weekday-header-click create
   *  (mode "create" only). `initialRepeatsWeekly` pre-checks the "Repeats
   *  weekly" box (used by the weekday-header click). */
  prefill?: { date: string; time: string; initialRepeatsWeekly?: boolean } | null;
  onSaved: () => void;
}

export function EventFormModal({
  open,
  onClose,
  groupId,
  manageableGroups,
  mode,
  scope,
  occurrence,
  prefill,
  onSaved,
}: EventFormModalProps) {
  return (
    <Modal open={open} onClose={onClose} maxWidth={540}>
      {open ? (
        <EventFormContent
          key={`${mode}-${occurrence?.eventId ?? "new"}-${occurrence?.occurrenceStart ?? ""}-${scope}-${prefill?.date ?? ""}-${prefill?.time ?? ""}`}
          onClose={onClose}
          groupId={groupId}
          manageableGroups={manageableGroups}
          mode={mode}
          scope={scope}
          occurrence={occurrence ?? null}
          prefill={prefill ?? null}
          onSaved={onSaved}
        />
      ) : null}
    </Modal>
  );
}

function EventFormContent({
  onClose,
  groupId,
  manageableGroups,
  mode,
  scope,
  occurrence,
  prefill,
  onSaved,
}: {
  onClose: () => void;
  groupId: string;
  manageableGroups: Group[];
  mode: "create" | "edit";
  scope: EditScope;
  occurrence: CalendarOccurrence | null;
  prefill: { date: string; time: string; initialRepeatsWeekly?: boolean } | null;
  onSaved: () => void;
}) {
  const { t } = useTranslation();
  const [selectedGroupId, setSelectedGroupId] = useState(() =>
    mode === "edit" || manageableGroups.some((group) => group.id === groupId)
      ? groupId
      : (manageableGroups[0]?.id ?? ""),
  );

  const scopeThis = mode === "edit" && scope === "this";
  // Fields the backend cannot apply to a single occurrence exception (see
  // updateThis in lib/services/calendar-service.ts: only title/description/
  // location/start/durationMinutes are overridable per-occurrence — the
  // recurrence pattern, color, and linked meeting are series-level only).
  const scopedFieldsDisabled = scopeThis;

  // Timezone is not user-choosable — always the browser-detected zone,
  // applied consistently to how the form both displays and submits the
  // start time (even when editing an event originally created in a
  // different zone), matching how the simplified UI presents everything in
  // the viewer's own local time.
  const browserTimezone = useMemo(() => getBrowserTimeZone(), []);

  const initial = useMemo(() => {
    if (occurrence) {
      const startParts = utcToZonedParts(new Date(occurrence.start), browserTimezone);
      return { startDate: partsToDateInput(startParts), startTime: partsToTimeInput(startParts) };
    }
    if (prefill) {
      return { startDate: prefill.date, startTime: prefill.time };
    }
    const startParts = utcToZonedParts(new Date(), browserTimezone);
    return { startDate: partsToDateInput(startParts), startTime: "12:00" };
  }, [occurrence, prefill, browserTimezone]);

  const initialColor: EventColorKey =
    occurrence && occurrence.color in EVENT_COLORS
      ? (occurrence.color as EventColorKey)
      : DEFAULT_EVENT_COLOR;

  const [title, setTitle] = useState(occurrence?.title ?? "");
  const [description, setDescription] = useState(occurrence?.description ?? "");
  const [descriptionExpanded, setDescriptionExpanded] = useState(Boolean(occurrence?.description));
  const [meetingId, setMeetingId] = useState<string | null>(occurrence?.meetingId ?? null);
  const [meetings, setMeetings] = useState<Meeting[]>([]);
  const [meetingsLoading, setMeetingsLoading] = useState(false);
  const [startDate, setStartDate] = useState(initial.startDate);
  const [startTime, setStartTime] = useState(initial.startTime);
  const [durationMinutes, setDurationMinutes] = useState(occurrence?.durationMinutes ?? 60);
  const [color, setColor] = useState<EventColorKey>(initialColor);
  // The feed (GET /api/calendar) only exposes `isRecurring`, never the raw
  // rrule string, so on mount (edit mode, scope 'following'/'all') we fetch
  // the full event via GET /api/events/[id] and classify its rrule to
  // pre-fill the recurrence select: an exact simple-weekly pattern (optionally
  // with UNTIL) becomes "weekly" (+ lastDate); anything else (or a failed
  // fetch) becomes "custom" — see the RecurrenceMode comment above for how
  // "custom" is preserved on submit.
  const [recurrenceMode, setRecurrenceMode] = useState<RecurrenceMode>(
    prefill?.initialRepeatsWeekly ? "weekly" : "none",
  );
  const [lastDate, setLastDate] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const showRecurrenceEditor = mode === "create" || scope === "following" || scope === "all";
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
        if (isSimpleWeeklyRecurrence(parsed)) {
          setRecurrenceMode("weekly");
          setLastDate(parsed.endMode === "until" ? parsed.until : null);
        } else {
          // Unknown pattern (fetch failed) — treated the same as a genuine
          // legacy custom pattern: the Repeats checkbox renders checked with
          // a muted "(custom repeat pattern kept)" note, and the rrule is
          // preserved via the omit-on-submit mechanism unless the user
          // unchecks it (which sends rrule: null and drops to "none").
          setRecurrenceMode("custom");
        }
      })
      .catch(() => {
        if (!cancelled) setRecurrenceMode("custom");
      });
    return () => {
      cancelled = true;
    };
  }, [shouldFetchRecurrence]);

  // Loads the group's meetings for the optional "linked meeting" picker.
  // Fetched once per mounted form instance.
  useEffect(() => {
    let cancelled = false;
    setMeetings([]);
    setMeetingsLoading(true);
    meetingsApi
      .list(selectedGroupId)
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
  }, [selectedGroupId]);

  // "Last date" must always fall on the start date's own weekday — if the
  // start date's weekday changes (user edits it) while a last date is
  // already set and no longer matches, CLEAR it (force re-selection) rather
  // than silently moving it to a different date. The DatePickerField itself
  // enforces the weekday constraint declaratively (disabled matcher) — see
  // calendar_datepicker_decision.md requirement #0 — so no snap-on-change
  // handler is needed here any more.
  useEffect(() => {
    if (recurrenceMode !== "weekly" || !lastDate) return;
    if (weekdayCodeForDateInput(lastDate) !== weekdayCodeForDateInput(startDate)) {
      setLastDate(null);
    }
  }, [startDate, recurrenceMode, lastDate]);

  function buildStartAtIso(): string {
    const [sy, sm, sd] = startDate.split("-").map(Number);
    const [sh, smin] = startTime.split(":").map(Number);
    return zonedWallTimeToUtc(sy, sm, sd, sh, smin, browserTimezone).toISOString();
  }

  /** Explicit rrule for "none"/"weekly" — never used directly for "custom"
   *  (see the omit-on-submit handling at each call site below). */
  function computeExplicitRRule(): string | null {
    return recurrenceMode === "weekly" ? buildSimpleWeeklyRRule(startDate, lastDate) : null;
  }

  async function handleSubmit() {
    if (!title.trim()) {
      setError(t("calendar.form.error.titleRequired"));
      return;
    }
    if (mode === "create" && !manageableGroups.some((group) => group.id === selectedGroupId)) {
      setError(t("calendar.form.error.generic"));
      return;
    }

    setSaving(true);
    setError(null);
    try {
      const start = buildStartAtIso();
      const trimmedDescription = description.trim() || null;

      if (mode === "create") {
        await calendarApi.create({
          title: title.trim(),
          description: trimmedDescription,
          type: DEFAULT_EVENT_TYPE,
          groupId: selectedGroupId,
          start,
          durationMinutes,
          color,
          timezone: browserTimezone,
          rrule: computeExplicitRRule(),
          externalLink: null,
          meetingId,
        });
      } else if (occurrence) {
        if (scope === "this") {
          await calendarApi.update(occurrence.eventId, "this", occurrence.occurrenceStart, {
            title: title.trim(),
            description: trimmedDescription,
            start,
            durationMinutes,
          });
        } else {
          await calendarApi.update(
            occurrence.eventId,
            scope,
            scope === "following" ? occurrence.occurrenceStart : undefined,
            {
              title: title.trim(),
              description: trimmedDescription,
              start,
              durationMinutes,
              color,
              timezone: browserTimezone,
              // Omitted (not just null) only while the recurrence pattern is
              // still an unresolved "custom" — see the RecurrenceMode
              // comment above — so JSON.stringify drops the key and the
              // event's existing recurrence pattern is left untouched.
              rrule: recurrenceMode === "custom" ? undefined : computeExplicitRRule(),
              meetingId,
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
      disabled:
        !title.trim() ||
        (mode === "create" && !manageableGroups.some((group) => group.id === selectedGroupId)),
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
              background: "var(--status-error-bg)",
              border: "1px solid var(--status-error-border)",
              borderRadius: "var(--radius-md)",
              color: "var(--status-error-fg)",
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
        {mode === "create" && (
          <Field label={t("sidebar.group")} htmlFor="calendar-event-group" required>
            <Select
              value={selectedGroupId}
              onValueChange={(value) => {
                setSelectedGroupId(value);
                setMeetingId(null);
              }}
            >
              <SelectTrigger
                id="calendar-event-group"
                aria-label={t("sidebar.group")}
                aria-required="true"
                className="w-full"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {manageableGroups.map((group) => (
                  <SelectItem key={group.id} value={group.id}>
                    {group.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        )}

        <Field label={t("calendar.form.titleLabel")} required>
          <TextInput
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t("calendar.form.titlePlaceholder")}
            style={{ width: "100%" }}
          />
        </Field>

        <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
          <Field label={t("calendar.form.dateLabel")} required style={{ flex: 1, minWidth: 200 }}>
            <DateTimePickerField
              dateValue={startDate}
              timeValue={startTime}
              onChange={(d, tm) => {
                setStartDate(d);
                setStartTime(tm);
              }}
            />
          </Field>
          <Field label={t("calendar.form.meetingLabel")} style={{ flex: 1, minWidth: 200 }}>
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
        </div>

        <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
          <Field
            label={
              <span style={fieldLabelWithHelpStyle}>
                {t("calendar.form.durationLabel")}
                <HelpTip
                  label={t("calendar.form.durationHelpLabel")}
                  content={t("calendar.form.durationHelpContent")}
                />
              </span>
            }
            style={{ flex: 1, minWidth: 140 }}
          >
            <DurationPicker
              value={durationMinutes}
              onChange={setDurationMinutes}
              ariaLabel={t("duration.ariaLabel")}
              units={{ minute: t("duration.unitMinute"), hour: t("duration.unitHour") }}
            />
          </Field>

          {showRecurrenceEditor && (
            <Field
              label={
                <span style={fieldLabelWithHelpStyle}>
                  {t("calendar.form.repeatsLabel")}
                  <HelpTip
                    label={t("calendar.form.repeatsHelpLabel")}
                    content={t("calendar.form.repeatsHelpContent")}
                  />
                </span>
              }
              style={{ flex: 1, minWidth: 160 }}
            >
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 4,
                  minHeight: 36,
                  justifyContent: "center",
                }}
              >
                <label
                  htmlFor="calendar-event-repeats"
                  style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}
                >
                  <input
                    id="calendar-event-repeats"
                    type="checkbox"
                    checked={recurrenceMode !== "none"}
                    onChange={(e) => setRecurrenceMode(e.target.checked ? "weekly" : "none")}
                    style={{ width: 16, height: 16, cursor: "pointer", flexShrink: 0 }}
                  />
                  <Typography as="span" variant="bodySm" tone="secondary">
                    {t("calendar.form.repeatsWeeklyOn", {
                      day: weekdayLongNameForDateInput(startDate),
                    })}
                  </Typography>
                </label>
                {recurrenceMode === "custom" && (
                  <Typography
                    as="span"
                    variant="caption"
                    tone="tertiary"
                    style={{ marginLeft: 24 }}
                  >
                    {t("calendar.form.customRecurrenceNote")}
                  </Typography>
                )}
              </div>
            </Field>
          )}

          <Field label={t("calendar.form.colorLabel")} style={{ flex: 1, minWidth: 140 }}>
            <Select
              value={color}
              disabled={scopedFieldsDisabled}
              onValueChange={(v) => setColor(v as EventColorKey)}
            >
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {EVENT_COLOR_KEYS.map((key) => (
                  <SelectItem key={key} value={key}>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                      <span
                        aria-hidden
                        style={{
                          width: 10,
                          height: 10,
                          borderRadius: 999,
                          background: EVENT_COLORS[key].bg,
                          flexShrink: 0,
                        }}
                      />
                      {t(`calendar.form.color.${key}`)}
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        </div>

        {recurrenceMode === "weekly" && (
          <Field
            label={
              <span style={fieldLabelWithHelpStyle}>
                {t("calendar.form.lastDateLabel")}
                <HelpTip
                  label={t("calendar.form.lastDateHelpLabel")}
                  content={t("calendar.form.lastDateHelpContent", {
                    day: weekdayLongNameForDateInput(startDate),
                  })}
                />
              </span>
            }
          >
            <DatePickerField
              value={lastDate}
              onChange={setLastDate}
              minDate={startDate}
              allowedWeekday={weekdayNumberForDateInput(startDate)}
            />
          </Field>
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
      </div>

      <div style={{ padding: "16px 24px 24px" }}>
        <ButtonGroup variant="toolbar" size="sm" items={actions} className="justify-end" />
      </div>
    </div>
  );
}
