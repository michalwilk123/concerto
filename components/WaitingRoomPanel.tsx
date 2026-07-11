"use client";

import { useState } from "react";
import { ButtonGroup } from "@/components/ui/button-group";
import { Typography } from "@/components/ui/typography";
import { useTranslation } from "@/hooks/useTranslation";
import { roomApi, type WaitingParticipant } from "@/lib/api-client";

interface WaitingRoomPanelProps {
  meetingId: string;
  waiting: WaitingParticipant[];
  onParticipantHandled: (participantName: string) => void;
}

export default function WaitingRoomPanel({
  meetingId,
  waiting,
  onParticipantHandled,
}: WaitingRoomPanelProps) {
  const { t } = useTranslation();
  const [processing, setProcessing] = useState<Set<string>>(new Set());
  const [notice, setNotice] = useState<string | null>(null);

  const handleApprove = async (participantId: string, participantName: string) => {
    setProcessing((prev) => new Set(prev).add(participantId));
    try {
      // Typed `unknown` rather than relying on approveParticipant's declared
      // return type: it returns void today but is being changed (in lockstep
      // with the API route) to resolve the parsed `{status?: string}` body —
      // this check works correctly either way.
      const result: unknown = await roomApi.approveParticipant({ meetingId, participantId });
      // The meeting may have ended between this participant joining the
      // waiting room and this admit click — the server already deleted their
      // waiting-room entry and reports it via this status instead of an
      // error. Drop the row like a normal approval, but let the teacher know
      // there's nothing to admit into instead of showing nothing.
      if (
        result &&
        typeof result === "object" &&
        "status" in result &&
        (result as { status?: string }).status === "meeting_ended"
      ) {
        setNotice(t("waiting.meetingEnded"));
      }
      onParticipantHandled(participantName);
    } catch (err) {
      // A 404 here means the participant's waiting-room entry is already gone
      // (handled by another teacher, or the meeting ended) — nothing left to
      // retry, so drop the row instead of leaving a stuck "Admit" button.
      if (err instanceof Error && /not in waiting room/i.test(err.message)) {
        onParticipantHandled(participantName);
      } else {
        console.error("Failed to approve participant:", err);
      }
    } finally {
      setProcessing((prev) => {
        const next = new Set(prev);
        next.delete(participantId);
        return next;
      });
    }
  };

  const handleReject = async (participantId: string, participantName: string) => {
    setProcessing((prev) => new Set(prev).add(participantId));
    try {
      await roomApi.rejectParticipant({ meetingId, participantId });
      onParticipantHandled(participantName);
    } catch (err) {
      console.error("Failed to reject participant:", err);
    } finally {
      setProcessing((prev) => {
        const next = new Set(prev);
        next.delete(participantId);
        return next;
      });
    }
  };

  const handleAdmitAll = async () => {
    for (const participant of waiting) {
      await handleApprove(participant.participantId, participant.participantName);
    }
  };

  return (
    <div
      style={{
        flex: 1,
        minHeight: 0,
        overflowY: "auto",
        padding: "var(--space-md)",
        display: "flex",
        flexDirection: "column",
        gap: 12,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <Typography as="h3" variant="titleSm">
          {t("sidebar.waitingRoom")}
        </Typography>
        {waiting.length > 1 && (
          <ButtonGroup
            variant="toolbar"
            size="sm"
            items={[
              {
                id: "admitAll",
                label: t("waiting.admitAll"),
                tone: "primary",
                onClick: handleAdmitAll,
              },
            ]}
          />
        )}
      </div>

      {notice && (
        <Typography as="p" variant="bodySm" tone="danger">
          {notice}
        </Typography>
      )}

      {waiting.length === 0 ? (
        <Typography as="p" variant="bodySm" tone="tertiary">
          {t("waiting.noParticipants")}
        </Typography>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {waiting.map((participant) => (
            <div
              key={participant.participantId}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                padding: "8px 12px",
                background: "var(--bg-primary)",
                borderRadius: "var(--radius-md)",
                border: "1px solid var(--border-subtle)",
              }}
            >
              <Typography as="span" variant="bodySm">
                {participant.participantName}
              </Typography>
              <ButtonGroup
                variant="toolbar"
                size="sm"
                items={[
                  {
                    id: "admit",
                    label: t("waiting.admit"),
                    tone: "primary",
                    onClick: () =>
                      handleApprove(participant.participantId, participant.participantName),
                    loading: processing.has(participant.participantId),
                  },
                  {
                    id: "reject",
                    label: t("waiting.reject"),
                    tone: "danger",
                    onClick: () =>
                      handleReject(participant.participantId, participant.participantName),
                    loading: processing.has(participant.participantId),
                  },
                ]}
              />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
