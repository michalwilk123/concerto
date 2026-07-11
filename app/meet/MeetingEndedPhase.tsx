"use client";

import { AppHeader } from "@/components/AppHeader";
import { InlineButton } from "@/components/ui/inline-button";
import { useTranslation } from "@/hooks/useTranslation";

interface MeetingEndedPhaseProps {
  onBack: () => void;
}

export default function MeetingEndedPhase({ onBack }: MeetingEndedPhaseProps) {
  const { t } = useTranslation();

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        minHeight: "100vh",
        background: "var(--bg-primary)",
      }}
    >
      <AppHeader mode="meet" />
      <div
        style={{
          flex: 1,
          display: "flex",
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <div
          style={{
            background: "var(--bg-secondary)",
            padding: "var(--space-2xl)",
            borderRadius: "var(--radius-lg)",
            border: "1px solid var(--border-subtle)",
            textAlign: "center",
            maxWidth: 420,
            width: "100%",
          }}
        >
          <h2 style={{ margin: "0 0 var(--space-sm)", color: "var(--text-primary)" }}>
            {t("room.meetingEnded.title")}
          </h2>
          <p
            style={{
              color: "var(--text-secondary)",
              margin: "0 0 var(--space-xl)",
              fontSize: "0.9rem",
            }}
          >
            {t("room.meetingEnded.message")}
          </p>
          <InlineButton
            variant="secondary"
            size="sm"
            onClick={onBack}
            style={{ padding: "var(--space-sm) var(--space-xl)" }}
          >
            {t("room.error.backToDashboard")}
          </InlineButton>
        </div>
      </div>
    </div>
  );
}
