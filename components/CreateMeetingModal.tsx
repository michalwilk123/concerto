"use client";

import { DateTime } from "luxon";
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
import { groupsApi, type MeetingPatchData, meetingsApi, roomApi } from "@/lib/api-client";
import type { Group, GroupMember } from "@/types/group";
import type { AccessPolicy, EntryPolicy, Meeting } from "@/types/meeting";

type MemberWithInfo = GroupMember & { userName: string; userEmail: string };

function browserTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function timezoneList(): string[] {
  try {
    if (typeof Intl.supportedValuesOf === "function") {
      return Intl.supportedValuesOf("timeZone");
    }
  } catch {
    // fall through to the single-entry fallback below
  }
  return [browserTimezone()];
}

/** Combine a `yyyy-MM-dd` date + `HH:mm` time, interpreted as wall-clock time in `zone`,
 *  into a UTC ISO instant. Returns null if the inputs don't parse. */
function combineToISO(date: string, time: string, zone: string): string | null {
  if (!date || !time) return null;
  const dt = DateTime.fromISO(`${date}T${time}`, { zone });
  if (!dt.isValid) return null;
  return dt.toUTC().toISO();
}

/** Inverse of combineToISO: split a UTC ISO instant into date/time components as they'd
 *  read on a wall clock in `zone`, for prefilling the date/time inputs in edit mode. */
function isoToParts(iso: string, zone: string): { date: string; time: string } {
  const dt = DateTime.fromISO(iso, { zone: "utc" }).setZone(zone);
  return { date: dt.toFormat("yyyy-MM-dd"), time: dt.toFormat("HH:mm") };
}

interface CreateMeetingModalProps {
  open: boolean;
  onClose: () => void;
  /** Create mode only: called with the id of the newly created meeting. */
  onCreated?: (meetingId: string) => void;
  /** Edit mode only: called with the patched meeting. */
  onUpdated?: (meeting: Meeting) => void;
  defaultName?: string;
  /** Edit mode: id + group of an existing meeting. When set, the modal loads the full
   *  meeting via GET /api/meetings/[id], locks the group, and PATCHes only the fields
   *  the user actually changed instead of creating a new meeting. */
  editMeetingId?: string;
  editGroupId?: string;
}

export function CreateMeetingModal({
  open,
  onClose,
  onCreated,
  onUpdated,
  defaultName = "",
  editMeetingId,
  editGroupId,
}: CreateMeetingModalProps) {
  return (
    <Modal open={open} onClose={onClose} maxWidth={480}>
      {open ? (
        <CreateMeetingModalContent
          key={`meeting-modal-${editMeetingId ?? "create"}-${defaultName}`}
          onClose={onClose}
          onCreated={onCreated}
          onUpdated={onUpdated}
          defaultName={defaultName}
          editMeetingId={editMeetingId}
          editGroupId={editGroupId}
        />
      ) : null}
    </Modal>
  );
}

interface CreateMeetingModalContentProps {
  onClose: () => void;
  onCreated?: (meetingId: string) => void;
  onUpdated?: (meeting: Meeting) => void;
  defaultName: string;
  editMeetingId?: string;
  editGroupId?: string;
}

function CreateMeetingModalContent({
  onClose,
  onCreated,
  onUpdated,
  defaultName,
  editMeetingId,
  editGroupId,
}: CreateMeetingModalContentProps) {
  const { t } = useTranslation();
  const isEdit = !!editMeetingId;

  const [meetingName, setMeetingName] = useState(defaultName);
  const [selectedGroupId, setSelectedGroupId] = useState("");
  const [groups, setGroups] = useState<Group[]>([]);
  const [fetchingGroups, setFetchingGroups] = useState(!isEdit);
  const [groupLabel, setGroupLabel] = useState<string | null>(null);

  const [accessPolicy, setAccessPolicy] = useState<AccessPolicy>("signed_in");
  const [entryPolicy, setEntryPolicy] = useState<EntryPolicy>("after_host");
  const [requiresApproval, setRequiresApproval] = useState(false);

  const [scheduleEnabled, setScheduleEnabled] = useState(false);
  const [scheduleDate, setScheduleDate] = useState("");
  const [scheduleStartTime, setScheduleStartTime] = useState("");
  const [scheduleEndTime, setScheduleEndTime] = useState("");
  const [scheduleTimezone, setScheduleTimezone] = useState(() => browserTimezone());
  const [timezones] = useState(() => timezoneList());

  const [members, setMembers] = useState<MemberWithInfo[]>([]);
  const [membersLoading, setMembersLoading] = useState(false);
  const [membersError, setMembersError] = useState<string | null>(null);
  const [participantIds, setParticipantIds] = useState<string[]>([]);
  const [participantSearch, setParticipantSearch] = useState("");

  const [original, setOriginal] = useState<Meeting | null>(null);
  const [loadingMeeting, setLoadingMeeting] = useState(isEdit);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const groupId = isEdit ? (editGroupId ?? "") : selectedGroupId || groups[0]?.id || "";

  // Create mode: load the teacher's groups for the group picker.
  useEffect(() => {
    if (isEdit) return;
    let cancelled = false;
    groupsApi
      .list()
      .then((g) => {
        if (!cancelled) setGroups(g);
      })
      .catch(() => {
        if (!cancelled) setError(t("createMeeting.loadGroupsFailed"));
      })
      .finally(() => {
        if (!cancelled) setFetchingGroups(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isEdit, t]);

  // Edit mode: load the meeting's full details (incl. participantUserIds) to prefill the form.
  useEffect(() => {
    if (!isEdit || !editMeetingId) return;
    let cancelled = false;
    setLoadingMeeting(true);
    meetingsApi
      .get(editMeetingId)
      .then((m) => {
        if (cancelled) return;
        setOriginal(m);
        setMeetingName(m.name);
        setAccessPolicy(m.accessPolicy);
        setEntryPolicy(m.entryPolicy);
        setRequiresApproval(m.requiresApproval);
        setParticipantIds(m.participantUserIds ?? []);
        if (m.scheduledStart) {
          const zone = m.scheduleTimezone || browserTimezone();
          const start = isoToParts(m.scheduledStart, zone);
          setScheduleEnabled(true);
          setScheduleDate(start.date);
          setScheduleStartTime(start.time);
          setScheduleTimezone(zone);
          if (m.scheduledEnd) {
            setScheduleEndTime(isoToParts(m.scheduledEnd, zone).time);
          }
        }
      })
      .catch((e) => {
        if (!cancelled) {
          setError(e instanceof Error ? e.message : t("createMeeting.loadMeetingFailed"));
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingMeeting(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isEdit, editMeetingId, t]);

  // Edit mode: resolve the (fixed) group's name for display.
  useEffect(() => {
    if (!isEdit || !editGroupId) return;
    let cancelled = false;
    groupsApi
      .get(editGroupId)
      .then((g) => {
        if (!cancelled) setGroupLabel(g.name);
      })
      .catch(() => {
        // Non-critical — the group id is still functionally correct without a label.
      });
    return () => {
      cancelled = true;
    };
  }, [isEdit, editGroupId]);

  // Load group members whenever the effective group is known — used by the participants
  // picker (only rendered for accessPolicy === "assigned", but fetched eagerly so toggling
  // the policy back and forth doesn't re-trigger a fetch each time).
  useEffect(() => {
    if (!groupId) {
      setMembers([]);
      return;
    }
    let cancelled = false;
    setMembersLoading(true);
    setMembersError(null);
    groupsApi
      .getMembers(groupId)
      .then((m) => {
        if (!cancelled) setMembers(m);
      })
      .catch(() => {
        if (!cancelled) setMembersError(t("createMeeting.participantsLoadFailed"));
      })
      .finally(() => {
        if (!cancelled) setMembersLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [groupId, t]);

  // Create mode: switching the target group invalidates any selected participants
  // from the previous group (edit mode never changes the group).
  const handleGroupChange = (nextGroupId: string) => {
    setSelectedGroupId(nextGroupId);
    setParticipantIds([]);
    setParticipantSearch("");
  };

  const filteredMembers = useMemo(() => {
    const q = participantSearch.trim().toLowerCase();
    if (!q) return members;
    return members.filter(
      (m) => m.userName.toLowerCase().includes(q) || m.userEmail.toLowerCase().includes(q),
    );
  }, [members, participantSearch]);

  const toggleParticipant = (userId: string) => {
    setParticipantIds((prev) =>
      prev.includes(userId) ? prev.filter((id) => id !== userId) : [...prev, userId],
    );
  };

  const scheduleConfigured = scheduleEnabled && !!scheduleDate && !!scheduleStartTime;
  const showNoParticipantsWarning = accessPolicy === "assigned" && participantIds.length === 0;

  /** Validates and resolves the schedule inputs into ISO instants. Returns undefined (with
   *  an error already set) if the inputs are invalid; null values mean "not scheduled". */
  function resolveSchedule(): { start: string | null; end: string | null } | undefined {
    if (!scheduleEnabled) return { start: null, end: null };
    if (!scheduleDate || !scheduleStartTime) {
      setError(t("createMeeting.scheduleIncomplete"));
      return undefined;
    }
    const start = combineToISO(scheduleDate, scheduleStartTime, scheduleTimezone);
    if (!start) {
      setError(t("createMeeting.scheduleIncomplete"));
      return undefined;
    }
    let end: string | null = null;
    if (scheduleEndTime) {
      end = combineToISO(scheduleDate, scheduleEndTime, scheduleTimezone);
      if (end && new Date(end).getTime() < new Date(start).getTime()) {
        setError(t("createMeeting.scheduleEndBeforeStart"));
        return undefined;
      }
    }
    return { start, end };
  }

  const handleCreate = async () => {
    if (!meetingName.trim() || !groupId) return;
    setError(null);
    const schedule = resolveSchedule();
    if (!schedule) return;
    setLoading(true);
    try {
      const data = await roomApi.create({
        displayName: meetingName.trim(),
        groupId,
        accessPolicy,
        entryPolicy,
        requiresApproval,
        scheduledStart: schedule.start ?? undefined,
        scheduledEnd: schedule.end ?? undefined,
        scheduleTimezone: schedule.start ? scheduleTimezone : undefined,
        participantUserIds: accessPolicy === "assigned" ? participantIds : undefined,
      });
      onCreated?.(data.meetingId);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : t("createMeeting.createFailed"));
    } finally {
      setLoading(false);
    }
  };

  const handleUpdate = async () => {
    if (!meetingName.trim() || !original || !editMeetingId) return;
    setError(null);
    const schedule = resolveSchedule();
    if (!schedule) return;
    setLoading(true);
    try {
      const patch: MeetingPatchData = {};
      if (meetingName.trim() !== original.name) patch.name = meetingName.trim();
      if (accessPolicy !== original.accessPolicy) patch.accessPolicy = accessPolicy;
      if (entryPolicy !== original.entryPolicy) patch.entryPolicy = entryPolicy;
      if (requiresApproval !== original.requiresApproval) patch.requiresApproval = requiresApproval;

      if (schedule.start !== original.scheduledStart) patch.scheduledStart = schedule.start;
      if (schedule.end !== (original.scheduledEnd ?? null)) patch.scheduledEnd = schedule.end;
      if (schedule.start && scheduleTimezone !== original.scheduleTimezone) {
        patch.scheduleTimezone = scheduleTimezone;
      }

      if (accessPolicy === "assigned") {
        const nextSorted = [...participantIds].sort();
        const prevSorted = [...(original.participantUserIds ?? [])].sort();
        if (JSON.stringify(nextSorted) !== JSON.stringify(prevSorted)) {
          patch.participantUserIds = participantIds;
        }
      }

      if (Object.keys(patch).length === 0) {
        onClose();
        return;
      }

      const updated = await meetingsApi.patch(editMeetingId, patch);
      onUpdated?.(updated);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : t("createMeeting.updateFailed"));
    } finally {
      setLoading(false);
    }
  };

  const submitDisabled = isEdit
    ? !meetingName.trim() || loadingMeeting || loading
    : !meetingName.trim() || !groupId || groups.length === 0 || loading;

  const actions: ButtonGroupItem[] = [
    {
      id: "cancel",
      label: t("createMeeting.cancel"),
      onClick: onClose,
    },
    {
      id: "submit",
      label: isEdit ? t("createMeeting.saveChanges") : t("createMeeting.submit"),
      tone: "primary",
      onClick: isEdit ? handleUpdate : handleCreate,
      loading,
      disabled: submitDisabled,
    },
  ];

  return (
    <div style={{ display: "flex", flexDirection: "column", maxHeight: "85vh" }}>
      <div style={{ padding: "24px 24px 0" }}>
        <Typography as="h2" variant="titleMd" style={{ margin: "0 0 20px 0" }}>
          {isEdit ? t("createMeeting.titleEdit") : t("createMeeting.titleCreate")}
        </Typography>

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

      <div style={{ flex: 1, overflowY: "auto", padding: "0 24px" }}>
        {isEdit && loadingMeeting ? (
          <Typography as="p" variant="bodySm" tone="tertiary" style={{ margin: "0 0 16px" }}>
            {t("createMeeting.loadingGroups")}
          </Typography>
        ) : (
          <>
            <Field label={t("createMeeting.nameLabel")} required style={{ marginBottom: 16 }}>
              <TextInput
                value={meetingName}
                onChange={(e) => setMeetingName(e.target.value)}
                placeholder={t("createMeeting.namePlaceholder")}
                style={{ width: "100%", fontSize: "0.84rem" }}
              />
            </Field>

            {isEdit ? (
              groupLabel && (
                <Field label={t("createMeeting.groupLabel")} style={{ marginBottom: 16 }}>
                  <Typography as="p" variant="bodySm" tone="secondary">
                    {groupLabel}
                  </Typography>
                </Field>
              )
            ) : fetchingGroups ? (
              <>
                <label htmlFor="create-meeting-group" style={{ display: "block", marginBottom: 6 }}>
                  <Typography as="span" variant="label" tone="secondary">
                    {t("createMeeting.groupLabel")}
                  </Typography>
                </label>
                <Typography as="p" variant="bodySm" tone="tertiary" style={{ margin: "0 0 16px" }}>
                  {t("createMeeting.loadingGroups")}
                </Typography>
              </>
            ) : groups.length === 0 ? (
              <>
                <label htmlFor="create-meeting-group" style={{ display: "block", marginBottom: 6 }}>
                  <Typography as="span" variant="label" tone="secondary">
                    {t("createMeeting.groupLabel")}
                  </Typography>
                </label>
                <Typography as="p" variant="bodySm" tone="tertiary" style={{ margin: "0 0 16px" }}>
                  {t("createMeeting.noGroups")}
                </Typography>
              </>
            ) : (
              <Field label={t("createMeeting.groupLabel")} required style={{ marginBottom: 16 }}>
                <Select value={groupId} onValueChange={handleGroupChange}>
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {groups.map((g) => (
                      <SelectItem key={g.id} value={g.id}>
                        {g.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            )}

            <Field label={t("createMeeting.accessPolicyLabel")} style={{ marginBottom: 16 }}>
              <Select
                value={accessPolicy}
                onValueChange={(v) => setAccessPolicy(v as AccessPolicy)}
              >
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="link">{t("createMeeting.accessPolicyLink")}</SelectItem>
                  <SelectItem value="signed_in">
                    {t("createMeeting.accessPolicySignedIn")}
                  </SelectItem>
                  <SelectItem value="assigned">
                    {t("createMeeting.accessPolicyAssigned")}
                  </SelectItem>
                </SelectContent>
              </Select>
            </Field>

            {accessPolicy === "assigned" && (
              <Field label={t("createMeeting.participantsLabel")} style={{ marginBottom: 16 }}>
                {membersLoading ? (
                  <Typography as="p" variant="bodySm" tone="tertiary">
                    {t("createMeeting.loadingGroups")}
                  </Typography>
                ) : membersError ? (
                  <Typography as="p" variant="bodySm" tone="danger">
                    {membersError}
                  </Typography>
                ) : members.length === 0 ? (
                  <Typography as="p" variant="bodySm" tone="tertiary">
                    {t("createMeeting.participantsNoMembers")}
                  </Typography>
                ) : (
                  <>
                    <TextInput
                      value={participantSearch}
                      onChange={(e) => setParticipantSearch(e.target.value)}
                      placeholder={t("createMeeting.participantsSearchPlaceholder")}
                      style={{ width: "100%", fontSize: "0.82rem", marginBottom: 6 }}
                    />
                    <div
                      style={{
                        maxHeight: 160,
                        overflowY: "auto",
                        border: "1px solid var(--border-subtle)",
                        borderRadius: "var(--radius-md)",
                        padding: 4,
                      }}
                    >
                      {filteredMembers.map((m) => (
                        <label
                          key={m.userId}
                          htmlFor={`meeting-participant-${m.userId}`}
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: 8,
                            padding: "6px 8px",
                            borderRadius: "var(--radius-sm)",
                            cursor: "pointer",
                          }}
                        >
                          <input
                            id={`meeting-participant-${m.userId}`}
                            type="checkbox"
                            checked={participantIds.includes(m.userId)}
                            onChange={() => toggleParticipant(m.userId)}
                            style={{ width: 14, height: 14, cursor: "pointer", flexShrink: 0 }}
                          />
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <Typography variant="bodySm" truncate style={{ display: "block" }}>
                              {m.userName}
                            </Typography>
                            <Typography
                              variant="meta"
                              tone="tertiary"
                              truncate
                              style={{ display: "block" }}
                            >
                              {m.userEmail}
                            </Typography>
                          </div>
                        </label>
                      ))}
                    </div>
                    {showNoParticipantsWarning && (
                      <Typography
                        as="p"
                        variant="caption"
                        tone="danger"
                        style={{ margin: "6px 0 0" }}
                      >
                        {t("createMeeting.participantsNoneWarning")}
                      </Typography>
                    )}
                  </>
                )}
              </Field>
            )}

            <Field
              label={t("createMeeting.entryPolicyLabel")}
              hint={
                !scheduleConfigured && entryPolicy === "at_start"
                  ? t("createMeeting.entryPolicyNeedsScheduleHint")
                  : t("createMeeting.entryPolicyHint")
              }
              style={{ marginBottom: 16 }}
            >
              <Select value={entryPolicy} onValueChange={(v) => setEntryPolicy(v as EntryPolicy)}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="after_host">
                    {t("createMeeting.entryPolicyAfterHost")}
                  </SelectItem>
                  <SelectItem value="at_start">{t("createMeeting.entryPolicyAtStart")}</SelectItem>
                  <SelectItem value="anytime">{t("createMeeting.entryPolicyAnytime")}</SelectItem>
                </SelectContent>
              </Select>
            </Field>

            <label
              htmlFor="create-meeting-approval"
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                marginBottom: 16,
                cursor: "pointer",
              }}
            >
              <input
                id="create-meeting-approval"
                type="checkbox"
                checked={requiresApproval}
                onChange={(e) => setRequiresApproval(e.target.checked)}
                style={{ width: 16, height: 16, cursor: "pointer" }}
              />
              <Typography as="span" variant="bodySm" tone="secondary">
                {t("createMeeting.requiresApprovalLabel")}
              </Typography>
            </label>

            <label
              htmlFor="create-meeting-schedule-toggle"
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                marginBottom: scheduleEnabled ? 12 : 20,
                cursor: "pointer",
              }}
            >
              <input
                id="create-meeting-schedule-toggle"
                type="checkbox"
                checked={scheduleEnabled}
                onChange={(e) => setScheduleEnabled(e.target.checked)}
                style={{ width: 16, height: 16, cursor: "pointer" }}
              />
              <Typography as="span" variant="bodySm" tone="secondary">
                {t("createMeeting.scheduleToggleLabel")}
              </Typography>
            </label>

            {scheduleEnabled && (
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 12,
                  marginBottom: 20,
                  padding: 12,
                  background: "var(--bg-tertiary)",
                  borderRadius: "var(--radius-md)",
                }}
              >
                <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                  <Field
                    label={t("createMeeting.scheduleDateLabel")}
                    style={{ flex: "1 1 140px", minWidth: 0 }}
                  >
                    <TextInput
                      type="date"
                      value={scheduleDate}
                      onChange={(e) => setScheduleDate(e.target.value)}
                      style={{ width: "100%", fontSize: "0.82rem" }}
                    />
                  </Field>
                  <Field
                    label={t("createMeeting.scheduleStartTimeLabel")}
                    style={{ flex: "1 1 110px", minWidth: 0 }}
                  >
                    <TextInput
                      type="time"
                      value={scheduleStartTime}
                      onChange={(e) => setScheduleStartTime(e.target.value)}
                      style={{ width: "100%", fontSize: "0.82rem" }}
                    />
                  </Field>
                  <Field
                    label={t("createMeeting.scheduleEndTimeLabel")}
                    style={{ flex: "1 1 110px", minWidth: 0 }}
                  >
                    <TextInput
                      type="time"
                      value={scheduleEndTime}
                      onChange={(e) => setScheduleEndTime(e.target.value)}
                      style={{ width: "100%", fontSize: "0.82rem" }}
                    />
                  </Field>
                </div>
                <Field label={t("createMeeting.scheduleTimezoneLabel")}>
                  <Select value={scheduleTimezone} onValueChange={setScheduleTimezone}>
                    <SelectTrigger className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {timezones.map((tz) => (
                        <SelectItem key={tz} value={tz}>
                          {tz}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
              </div>
            )}
          </>
        )}
      </div>

      <div style={{ padding: "0 24px 24px" }}>
        <ButtonGroup variant="toolbar" size="sm" items={actions} className="justify-end" />
      </div>
    </div>
  );
}
