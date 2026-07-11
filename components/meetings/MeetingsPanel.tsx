"use client";

import { Video } from "lucide-react";
import { useEffect, useState } from "react";
import { CreateMeetingModal } from "@/components/CreateMeetingModal";
import { MANAGE_TABLE_MAX_WIDTH, MANAGE_TABLE_MIN_WIDTH } from "@/components/manage/table-layout";
import { Button } from "@/components/ui/button";
import { ButtonGroup, type ButtonGroupItem } from "@/components/ui/button-group";
import { DataTableShell } from "@/components/ui/data-table-shell";
import { formatDurationMinutes } from "@/components/ui/duration-picker";
import { EmptyState } from "@/components/ui/empty-state";
import { EntityGridRow } from "@/components/ui/entity-list-row";
import { LoadingState } from "@/components/ui/loading-state";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Typography } from "@/components/ui/typography";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useTranslation } from "@/hooks/useTranslation";
import { useRouter } from "@/i18n/navigation";
import { meetingsApi } from "@/lib/api-client";
import { useMeetingsStore } from "@/stores/meetings-store";
import type { Meeting } from "@/types/meeting";

// Column tracks sum to 920 so the table lines up with the manage tables
// (920 + 40px padding === MANAGE_TABLE_MIN_WIDTH). The two setting selects only
// hold short values (Yes/No, Anyone/Group only), so their columns are narrow and
// the freed width goes to the Name and Scheduled columns. The "Needs approval"
// column gets a bit more width so its header stays on one line. The Actions
// column fits Join + Edit + Delete.
const MEETINGS_TABLE_COLUMNS = "215px 115px 160px 115px 95px 220px";

// Fixed width for the two setting selects so they hug their short values
// (Yes/No, Anyone/Group only) instead of stretching to fill the column.
const SETTING_SELECT_WIDTH = 92;

interface MeetingsPanelProps {
  groupId: string;
  selectedMeetingId?: string;
  onSelectMeeting?: (id: string) => void;
  headerExtra?: React.ReactNode;
  isPrivileged?: boolean;
}

function formatDate(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Scheduled start rendered in the viewer's local timezone, with the meeting's own
 *  schedule timezone shown secondary when it differs from the viewer's. */
function ScheduledCell({ meeting, t }: { meeting: Meeting; t: (key: string) => string }) {
  if (!meeting.scheduledStart) {
    return (
      <Typography variant="meta" tone="tertiary">
        {t("meetings.scheduleNotSet")}
      </Typography>
    );
  }
  const viewerZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const showZone = meeting.scheduleTimezone && meeting.scheduleTimezone !== viewerZone;
  const duration = formatDurationMinutes(meeting.scheduledDurationMinutes ?? 60, {
    minute: t("duration.unitMinute"),
    hour: t("duration.unitHour"),
  });
  return (
    <div style={{ minWidth: 0 }}>
      <Typography variant="meta" tone="secondary" style={{ display: "block" }}>
        {formatDate(meeting.scheduledStart)} · {duration}
      </Typography>
      {showZone && (
        <Typography variant="tiny" tone="tertiary" truncate style={{ display: "block" }}>
          {meeting.scheduleTimezone}
        </Typography>
      )}
    </div>
  );
}

// The visibility Select's option values are UI-only labels ("anyone" / "group"
// / "assigned"); these map them to/from the actual stored accessPolicy so an
// 'assigned' meeting round-trips correctly instead of being silently
// downgraded to 'link' or 'signed_in' by any interaction with the control.
type VisibilityValue = "anyone" | "group" | "assigned";

function accessPolicyToVisibilityValue(policy: Meeting["accessPolicy"]): VisibilityValue {
  if (policy === "link") return "anyone";
  if (policy === "assigned") return "assigned";
  return "group";
}

function visibilityValueToAccessPolicy(value: string): Meeting["accessPolicy"] {
  if (value === "anyone") return "link";
  if (value === "assigned") return "assigned";
  return "signed_in";
}

function visibilityLabel(policy: Meeting["accessPolicy"], t: (key: string) => string): string {
  if (policy === "link") return t("meetings.visibilityAnyone");
  if (policy === "assigned") return t("meetings.visibilityAssigned");
  return t("meetings.visibilityGroup");
}

export function MeetingsPanel({
  groupId,
  selectedMeetingId,
  onSelectMeeting,
  headerExtra,
  isPrivileged = true,
}: MeetingsPanelProps) {
  const router = useRouter();
  const { meetings, isLoading, fetchMeetings, addMeeting, patchMeeting, deleteMeeting } =
    useMeetingsStore();
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const [showCreateMeeting, setShowCreateMeeting] = useState(false);
  const [editMeetingId, setEditMeetingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState("");
  const setMeeting = useMeetingsStore((s) => s.setMeeting);

  useEffect(() => {
    fetchMeetings(groupId);
  }, [groupId, fetchMeetings]);

  const headers = [
    t("meetings.tableName"),
    t("meetings.tableCreated"),
    t("meetings.tableScheduled"),
    t("meetings.tableNeedsApproval"),
    t("meetings.tableCanBeSeen"),
    t("meetings.tableActions"),
  ];

  return (
    <div>
      <CreateMeetingModal
        open={showCreateMeeting}
        onClose={() => setShowCreateMeeting(false)}
        onCreated={async (meetingId) => {
          // Fetch just the created row instead of refetching the whole list.
          try {
            const created = await meetingsApi.get(meetingId);
            if (created.groupId === groupId) addMeeting(created);
          } catch {
            fetchMeetings(groupId);
          }
        }}
      />

      <CreateMeetingModal
        open={editMeetingId !== null}
        onClose={() => setEditMeetingId(null)}
        editMeetingId={editMeetingId ?? undefined}
        editGroupId={groupId}
        onUpdated={(updated) => setMeeting(updated)}
      />

      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          marginBottom: 16,
          maxWidth: MANAGE_TABLE_MAX_WIDTH,
          margin: "0 auto 16px",
        }}
      >
        <Typography as="h2" variant="titleMd">
          {t("meetings.title")}
        </Typography>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          {isPrivileged && (
            <Button variant="primary" size="sm" onClick={() => setShowCreateMeeting(true)}>
              {t("meetings.createButton")}
            </Button>
          )}
          {headerExtra}
        </div>
      </div>

      {actionError && (
        <p
          style={{
            color: "var(--accent-red)",
            fontSize: "0.85rem",
            margin: "0 auto 12px",
            maxWidth: MANAGE_TABLE_MAX_WIDTH,
          }}
        >
          {actionError}
        </p>
      )}

      {(() => {
        // Shared per-meeting callbacks for both the desktop table row and the
        // mobile card so the two layouts stay behaviourally identical.
        const rowProps = (m: Meeting) => ({
          meeting: m,
          isSelected: selectedMeetingId === m.id,
          isPrivileged,
          onSelect: onSelectMeeting ? () => onSelectMeeting(m.id) : undefined,
          onJoin: () => router.push(`/meet/${m.id}`),
          onEdit: isPrivileged ? () => setEditMeetingId(m.id) : undefined,
          onPatch: async (patch: {
            accessPolicy?: Meeting["accessPolicy"];
            requiresApproval?: boolean;
          }) => {
            setActionError("");
            try {
              await patchMeeting(m.id, patch);
            } catch {
              setActionError(t("meetings.updateFailed"));
            }
          },
          onDelete: async () => {
            setActionError("");
            try {
              await deleteMeeting(m.id);
            } catch {
              setActionError(t("meetings.deleteFailed"));
            }
          },
        });

        const emptyState = (
          <EmptyState
            icon={<Video size={32} />}
            title={t("meetings.emptyTitle")}
            subtitle={t("meetings.emptySubtitle")}
            padding="48px 20px"
          />
        );

        if (isMobile) {
          return (
            <LoadingState isLoading={isLoading} size={28} minHeight={120} padding="32px 0">
              {meetings.length > 0 ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  {meetings.map((m) => (
                    <MeetingCard key={m.id} {...rowProps(m)} />
                  ))}
                </div>
              ) : (
                emptyState
              )}
            </LoadingState>
          );
        }

        return (
          <DataTableShell
            name="meetings"
            headers={headers}
            headerLabels={headers}
            columns={MEETINGS_TABLE_COLUMNS}
            minTableWidth={MANAGE_TABLE_MIN_WIDTH}
            containerStyle={{ maxWidth: MANAGE_TABLE_MAX_WIDTH, margin: "0 auto" }}
            isLoading={isLoading}
            hasRows={meetings.length > 0}
            emptyState={emptyState}
          >
            {meetings.map((m, i) => (
              <MeetingRow key={m.id} {...rowProps(m)} isLast={i === meetings.length - 1} />
            ))}
          </DataTableShell>
        );
      })()}
    </div>
  );
}

function MeetingRow({
  meeting,
  isLast,
  isSelected,
  isPrivileged = true,
  onSelect,
  onJoin,
  onEdit,
  onPatch,
  onDelete,
}: {
  meeting: Meeting;
  isLast: boolean;
  isSelected?: boolean;
  isPrivileged?: boolean;
  onSelect?: () => void;
  onJoin: () => void;
  onEdit?: () => void;
  onPatch: (patch: { accessPolicy?: Meeting["accessPolicy"]; requiresApproval?: boolean }) => void;
  onDelete: () => void;
}) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const { t } = useTranslation();

  const actionItems: ButtonGroupItem[] = [
    {
      id: "join",
      label: t("meetings.join"),
      ariaLabel: t("meetings.joinTitle"),
      quiet: true,
      onClick: onJoin,
    },
  ];

  if (isPrivileged && onEdit && !confirmDelete) {
    actionItems.push({
      id: "edit",
      label: t("meetings.editButton"),
      ariaLabel: t("meetings.editTitle"),
      quiet: true,
      onClick: onEdit,
    });
  }

  if (isPrivileged) {
    if (confirmDelete) {
      actionItems.push({
        id: "confirmDelete",
        label: t("meetings.confirm"),
        tone: "danger",
        onClick: () => {
          onDelete();
          setConfirmDelete(false);
        },
      });
      actionItems.push({
        id: "cancelDelete",
        label: t("meetings.cancel"),
        onClick: () => setConfirmDelete(false),
      });
    } else {
      actionItems.push({
        id: "delete",
        label: t("meetings.deleteButton"),
        ariaLabel: t("meetings.deleteTitle"),
        quiet: true,
        tone: "danger",
        onClick: () => setConfirmDelete(true),
      });
    }
  }

  return (
    <EntityGridRow
      columns={MEETINGS_TABLE_COLUMNS}
      isLast={isLast}
      style={{
        cursor: onSelect ? "pointer" : undefined,
        // Selected rows use the app's purple accent (see EntityListRow) rather than
        // bg-tertiary, which matches the table header and made selection invisible.
        // Inset box-shadow draws the purple outline without shifting the grid layout.
        background: isSelected
          ? "color-mix(in srgb, var(--accent-purple) 10%, transparent)"
          : undefined,
        boxShadow: isSelected ? "inset 0 0 0 1px var(--accent-purple)" : undefined,
      }}
    >
      <Typography variant="bodySm" weight={500} truncate>
        {onSelect ? (
          <button
            type="button"
            onClick={onSelect}
            style={{
              appearance: "none",
              background: "none",
              border: "none",
              padding: 0,
              margin: 0,
              font: "inherit",
              color: "inherit",
              textAlign: "left",
              cursor: "pointer",
              width: "100%",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {meeting.name}
          </button>
        ) : (
          meeting.name
        )}
      </Typography>

      <Typography variant="meta" tone="tertiary">
        {formatDate(meeting.createdAt)}
      </Typography>

      <ScheduledCell meeting={meeting} t={t} />

      {/* Needs approval → requiresApproval */}
      {isPrivileged ? (
        <div style={{ width: SETTING_SELECT_WIDTH }} onClick={(e) => e.stopPropagation()}>
          <Select
            value={meeting.requiresApproval ? "yes" : "no"}
            onValueChange={(value) => onPatch({ requiresApproval: value === "yes" })}
          >
            <SelectTrigger variant="compact" aria-label={t("meetings.tableNeedsApproval")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="yes">{t("meetings.approvalYes")}</SelectItem>
              <SelectItem value="no">{t("meetings.approvalNo")}</SelectItem>
            </SelectContent>
          </Select>
        </div>
      ) : (
        <Typography variant="bodySm" tone="secondary">
          {meeting.requiresApproval ? t("meetings.approvalYes") : t("meetings.approvalNo")}
        </Typography>
      )}

      {/* Can be seen → accessPolicy ('link' = anyone, 'assigned' = assigned only, else = group only) */}
      {isPrivileged ? (
        <div style={{ width: SETTING_SELECT_WIDTH }} onClick={(e) => e.stopPropagation()}>
          <Select
            value={accessPolicyToVisibilityValue(meeting.accessPolicy)}
            onValueChange={(value) => {
              const nextPolicy = visibilityValueToAccessPolicy(value);
              if (nextPolicy !== meeting.accessPolicy) onPatch({ accessPolicy: nextPolicy });
            }}
          >
            <SelectTrigger variant="compact" aria-label={t("meetings.tableCanBeSeen")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="anyone">{t("meetings.visibilityAnyone")}</SelectItem>
              <SelectItem value="group">{t("meetings.visibilityGroup")}</SelectItem>
              <SelectItem value="assigned">{t("meetings.visibilityAssigned")}</SelectItem>
            </SelectContent>
          </Select>
        </div>
      ) : (
        <Typography variant="bodySm" tone="secondary">
          {visibilityLabel(meeting.accessPolicy, t)}
        </Typography>
      )}

      <div
        style={{ display: "flex", justifyContent: "center" }}
        onClick={(e) => e.stopPropagation()}
      >
        <ButtonGroup
          variant="toolbar"
          size="sm"
          collapse="never"
          aria-label={t("meetings.tableActions")}
          items={actionItems}
        />
      </div>
    </EntityGridRow>
  );
}

// Mobile layout: a stacked card instead of a wide grid row that would otherwise
// force horizontal scrolling on a phone.
function MeetingCard({
  meeting,
  isSelected,
  isPrivileged = true,
  onSelect,
  onJoin,
  onEdit,
  onPatch,
  onDelete,
}: {
  meeting: Meeting;
  isSelected?: boolean;
  isPrivileged?: boolean;
  onSelect?: () => void;
  onJoin: () => void;
  onEdit?: () => void;
  onPatch: (patch: { accessPolicy?: Meeting["accessPolicy"]; requiresApproval?: boolean }) => void;
  onDelete: () => void;
}) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const { t } = useTranslation();

  const actionItems: ButtonGroupItem[] = [
    {
      id: "join",
      label: t("meetings.join"),
      ariaLabel: t("meetings.joinTitle"),
      quiet: true,
      onClick: onJoin,
    },
  ];

  if (isPrivileged && onEdit && !confirmDelete) {
    actionItems.push({
      id: "edit",
      label: t("meetings.editButton"),
      ariaLabel: t("meetings.editTitle"),
      quiet: true,
      onClick: onEdit,
    });
  }

  if (isPrivileged) {
    if (confirmDelete) {
      actionItems.push({
        id: "confirmDelete",
        label: t("meetings.confirm"),
        tone: "danger",
        onClick: () => {
          onDelete();
          setConfirmDelete(false);
        },
      });
      actionItems.push({
        id: "cancelDelete",
        label: t("meetings.cancel"),
        onClick: () => setConfirmDelete(false),
      });
    } else {
      actionItems.push({
        id: "delete",
        label: t("meetings.deleteButton"),
        ariaLabel: t("meetings.deleteTitle"),
        quiet: true,
        tone: "danger",
        onClick: () => setConfirmDelete(true),
      });
    }
  }

  const stop = (e: React.MouseEvent) => e.stopPropagation();

  return (
    <div
      onClick={onSelect}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 10,
        padding: 14,
        borderRadius: "var(--radius-lg)",
        border: `1px solid ${isSelected ? "var(--accent-purple)" : "var(--border-subtle)"}`,
        background: isSelected
          ? "color-mix(in srgb, var(--accent-purple) 10%, var(--bg-secondary))"
          : "var(--bg-secondary)",
        cursor: onSelect ? "pointer" : undefined,
      }}
    >
      <div>
        <Typography variant="body" weight={600} truncate style={{ display: "block" }}>
          {meeting.name}
        </Typography>
        <Typography variant="meta" tone="tertiary" style={{ display: "block", marginTop: 2 }}>
          {formatDate(meeting.createdAt)}
        </Typography>
      </div>

      {meeting.scheduledStart && (
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <Typography variant="overline" tone="tertiary">
            {t("meetings.tableScheduled")}
          </Typography>
          <ScheduledCell meeting={meeting} t={t} />
        </div>
      )}

      <div style={{ display: "flex", gap: 16, flexWrap: "wrap" }}>
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }} onClick={stop}>
          <Typography variant="overline" tone="tertiary">
            {t("meetings.tableNeedsApproval")}
          </Typography>
          {isPrivileged ? (
            <div style={{ width: 120 }}>
              <Select
                value={meeting.requiresApproval ? "yes" : "no"}
                onValueChange={(value) => onPatch({ requiresApproval: value === "yes" })}
              >
                <SelectTrigger variant="compact" aria-label={t("meetings.tableNeedsApproval")}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="yes">{t("meetings.approvalYes")}</SelectItem>
                  <SelectItem value="no">{t("meetings.approvalNo")}</SelectItem>
                </SelectContent>
              </Select>
            </div>
          ) : (
            <Typography variant="bodySm" tone="secondary">
              {meeting.requiresApproval ? t("meetings.approvalYes") : t("meetings.approvalNo")}
            </Typography>
          )}
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 4 }} onClick={stop}>
          <Typography variant="overline" tone="tertiary">
            {t("meetings.tableCanBeSeen")}
          </Typography>
          {isPrivileged ? (
            <div style={{ width: 120 }}>
              <Select
                value={accessPolicyToVisibilityValue(meeting.accessPolicy)}
                onValueChange={(value) => {
                  const nextPolicy = visibilityValueToAccessPolicy(value);
                  if (nextPolicy !== meeting.accessPolicy) onPatch({ accessPolicy: nextPolicy });
                }}
              >
                <SelectTrigger variant="compact" aria-label={t("meetings.tableCanBeSeen")}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="anyone">{t("meetings.visibilityAnyone")}</SelectItem>
                  <SelectItem value="group">{t("meetings.visibilityGroup")}</SelectItem>
                  <SelectItem value="assigned">{t("meetings.visibilityAssigned")}</SelectItem>
                </SelectContent>
              </Select>
            </div>
          ) : (
            <Typography variant="bodySm" tone="secondary">
              {visibilityLabel(meeting.accessPolicy, t)}
            </Typography>
          )}
        </div>
      </div>

      <div style={{ display: "flex", justifyContent: "flex-end" }} onClick={stop}>
        <ButtonGroup
          variant="toolbar"
          size="sm"
          collapse="never"
          aria-label={t("meetings.tableActions")}
          items={actionItems}
        />
      </div>
    </div>
  );
}
