"use client";

import { useRealtimeKitMeeting, useRealtimeKitSelector } from "@cloudflare/realtimekit-react";
import { Shield, ShieldOff } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { ButtonGroup } from "@/components/ui/button-group";
import { useTranslation } from "@/hooks/useTranslation";
import { meetingsApi, roomApi } from "@/lib/api-client";
import { useRoomStore } from "@/stores/room-store";
import type { Role, RoomParticipant } from "@/types/room";
import { isTeacher, presetToRole } from "@/types/room";
import ConfirmDialog from "./ConfirmDialog";
import { useToast } from "./Toast";

interface ParticipantMenuProps {
  participants: RoomParticipant[];
}

export default function ParticipantMenu({ participants }: ParticipantMenuProps) {
  const { meetingId, role } = useRoomStore();
  const { t } = useTranslation();
  const [selectedParticipant, setSelectedParticipant] = useState<string | null>(null);
  const [showMenu, setShowMenu] = useState(false);
  const [kickTarget, setKickTarget] = useState<{ id: string; name: string } | null>(null);
  const [requiresApproval, setRequiresApproval] = useState(false);
  const [togglingApproval, setTogglingApproval] = useState(false);
  const toast = useToast();

  // `participants` (RoomParticipant[], built by VideoRoom) only carries RTK's
  // own per-connection peer id in `.id` — unique per session, but not the
  // stable server-minted `participantId` the room-store now keys everything
  // by (see lib/room-store.ts). RTK mirrors that same id back to the client
  // as `customParticipantId` on both `meeting.self` and every joined
  // Participant (set at creation via lib/realtimekit.ts's addParticipant ->
  // custom_participant_id — see lib/api-helpers.ts's createRealtimeKitParticipant).
  // Read it directly here (ParticipantMenu renders inside VideoRoom's
  // RealtimeKitProvider) rather than keying self/menu-target off displayName,
  // which collides when two participants share a name.
  const { meeting } = useRealtimeKitMeeting();
  const selfCustomParticipantId = useRealtimeKitSelector((m) => m.self.customParticipantId);
  const joinedParticipants = useRealtimeKitSelector((m) => m.participants.joined.toArray());
  const selfId = selfCustomParticipantId || meeting.self.id;
  const stableIdByRtkId = useMemo(() => {
    const map = new Map<string, string>();
    map.set(meeting.self.id, selfId);
    for (const p of joinedParticipants) {
      map.set(p.id, p.customParticipantId || p.id);
    }
    return map;
  }, [meeting.self.id, selfId, joinedParticipants]);
  const stableId = (participant: RoomParticipant) =>
    stableIdByRtkId.get(participant.id) ?? participant.id;

  const isTeacherRole = isTeacher(role);

  useEffect(() => {
    if (!meetingId || !isTeacherRole) return;
    meetingsApi.get(meetingId).then((m) => setRequiresApproval(m.requiresApproval)).catch(() => {});
  }, [meetingId, isTeacherRole]);

  const handleToggleApproval = async () => {
    if (togglingApproval) return;
    setTogglingApproval(true);
    const next = !requiresApproval;
    try {
      await meetingsApi.patch(meetingId, { requiresApproval: next });
      setRequiresApproval(next);
    } catch {
      toast.error(t("meetings.updateFailed"));
    } finally {
      setTogglingApproval(false);
    }
  };

  const handleKick = async (targetId: string, targetName: string) => {
    setKickTarget(null);
    try {
      await roomApi.kick({ meetingId, targetIdentity: targetId });
      toast.success(t("participants.kickedSuccess", { name: targetName }));
      setShowMenu(false);
      setSelectedParticipant(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("participants.kickFailed"));
    }
  };

  const getParticipantRole = (participant: RoomParticipant): Role => {
    return presetToRole(participant.presetName);
  };

  const toggleMenu = (id: string) => {
    if (selectedParticipant === id && showMenu) {
      setShowMenu(false);
      setSelectedParticipant(null);
    } else {
      setSelectedParticipant(id);
      setShowMenu(true);
    }
  };

  const getRoleBadge = (participantRole: string) => {
    switch (participantRole) {
      case "teacher":
        return { label: t("participants.teacher"), bg: "var(--accent-green)" };
      default:
        return { label: t("participants.student"), bg: "var(--accent-purple, #8b5cf6)" };
    }
  };

  return (
    <div
      style={{
        flex: 1,
        overflowY: "auto",
        padding: "var(--space-lg)",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          marginBottom: "var(--space-md)",
        }}
      >
        <div
          style={{
            fontSize: "0.75rem",
            color: "var(--text-tertiary)",
            fontWeight: 500,
          }}
        >
          {t("participants.count", { count: String(participants.length) })}
        </div>
        {isTeacherRole && (
          <ButtonGroup
            variant="toolbar"
            size="sm"
            items={[
              {
                id: "toggleApproval",
                label: requiresApproval
                  ? t("meetings.disableApproval")
                  : t("meetings.enableApproval"),
                icon: requiresApproval ? <Shield size={11} /> : <ShieldOff size={11} />,
                tone: requiresApproval ? "primary" : "neutral",
                quiet: true,
                disabled: togglingApproval,
                loading: togglingApproval,
                onClick: handleToggleApproval,
              },
            ]}
          />
        )}
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-sm)" }}>
        {participants.map((participant) => {
          const participantRole = getParticipantRole(participant);
          const badge = getRoleBadge(participantRole);
          const participantStableId = stableId(participant);
          const isSelf = participantStableId === selfId;
          const isSelected = selectedParticipant === participantStableId && showMenu;

          return (
            <div key={participant.id}>
              <button
                onClick={() => !isSelf && isTeacherRole && toggleMenu(participantStableId)}
                style={{
                  width: "100%",
                  padding: "var(--space-sm) var(--space-md)",
                  background: isSelected ? "var(--bg-elevated)" : "var(--bg-tertiary)",
                  border: "none",
                  borderRadius: "var(--radius-sm)",
                  color: "var(--text-primary)",
                  cursor: isSelf || !isTeacherRole ? "default" : "pointer",
                  textAlign: "left",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                }}
              >
                <span style={{ fontSize: "0.875rem" }}>
                  {participant.name}
                  {isSelf && (
                    <span style={{ color: "var(--text-tertiary)", marginLeft: "var(--space-xs)" }}>
                      ({t("participants.you")})
                    </span>
                  )}
                </span>
                <Badge label={badge.label} color={badge.bg} />
              </button>
              {isSelected && !isSelf && isTeacherRole && (
                <div
                  style={{
                    marginTop: "var(--space-xs)",
                    padding: "var(--space-sm)",
                    background: "var(--bg-tertiary)",
                    borderRadius: "var(--radius-sm)",
                    display: "flex",
                    flexDirection: "column",
                    gap: "var(--space-xs)",
                  }}
                >
                  {participantRole !== "teacher" && (
                    <ButtonGroup
                      variant="toolbar"
                      size="sm"
                      items={[
                        {
                          id: "kick",
                          label: t("participants.kick"),
                          tone: "danger",
                          onClick: () =>
                            setKickTarget({ id: participantStableId, name: participant.name }),
                        },
                      ]}
                    />
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <ConfirmDialog
        open={!!kickTarget}
        title={t("participants.kickTitle")}
        message={t("participants.kickMessage", { name: kickTarget?.name ?? "" })}
        confirmLabel={t("participants.kick")}
        cancelLabel={t("participants.cancel")}
        variant="danger"
        onConfirm={() => kickTarget && handleKick(kickTarget.id, kickTarget.name)}
        onCancel={() => setKickTarget(null)}
      />
    </div>
  );
}
