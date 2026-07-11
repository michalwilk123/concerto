"use client";

import { useEffect, useState } from "react";
import { AppHeader } from "@/components/AppHeader";
import { InlineButton } from "@/components/ui/inline-button";
import { useTranslation } from "@/hooks/useTranslation";

interface WaitingForStartPhaseProps {
  scheduledStart: string | null;
  /** Role-appropriate time this caller may actually join (5 minutes before
   *  scheduledStart for teachers/admins, scheduledStart itself for members).
   *  Falls back to scheduledStart when absent (e.g. before the first status
   *  round-trip has resolved it). Drives the countdown; scheduledStart alone
   *  still drives the "scheduled for" display text below. */
  opensAt?: string | null;
  onBack: () => void;
}

interface Countdown {
  days: number;
  hours: number;
  minutes: number;
  seconds: number;
}

function countdownTo(iso: string): Countdown | null {
  const diff = new Date(iso).getTime() - Date.now();
  if (Number.isNaN(diff) || diff <= 0) return null;
  const totalSeconds = Math.floor(diff / 1000);
  return {
    days: Math.floor(totalSeconds / 86400),
    hours: Math.floor((totalSeconds % 86400) / 3600),
    minutes: Math.floor((totalSeconds % 3600) / 60),
    seconds: totalSeconds % 60,
  };
}

function CountdownUnit({ value, label }: { value: number; label: string }) {
  return (
    <div style={{ minWidth: 56 }}>
      <div
        style={{
          fontSize: "1.6rem",
          fontWeight: 700,
          fontVariantNumeric: "tabular-nums",
          color: "var(--text-primary)",
          lineHeight: 1.2,
        }}
      >
        {String(value).padStart(2, "0")}
      </div>
      <div
        style={{
          fontSize: "0.68rem",
          fontWeight: 600,
          textTransform: "uppercase",
          letterSpacing: "0.06em",
          color: "var(--text-tertiary)",
        }}
      >
        {label}
      </div>
    </div>
  );
}

export default function WaitingForStartPhase({
  scheduledStart,
  opensAt,
  onBack,
}: WaitingForStartPhaseProps) {
  const { t } = useTranslation();
  // The countdown always targets the caller's own role-appropriate open time
  // (opensAt) — for teachers/admins that's 5 minutes before scheduledStart, so
  // their countdown reaching zero means "you may enter now to test mic/camera",
  // not "the meeting has started". Falls back to scheduledStart if opensAt
  // hasn't arrived yet.
  const target = opensAt ?? scheduledStart ?? null;
  const [countdown, setCountdown] = useState<Countdown | null>(() =>
    target ? countdownTo(target) : null,
  );

  // Tick the countdown every second. The actual phase transition is driven by the
  // parent's /api/room/status polling (app/meet/[key]/page.tsx) — when the status
  // stops being waiting_for_start it re-runs the full join flow — so this effect is
  // purely visual and can safely show "starting now" while the last poll settles.
  useEffect(() => {
    if (!target) {
      setCountdown(null);
      return;
    }
    setCountdown(countdownTo(target));
    const interval = setInterval(() => {
      setCountdown(countdownTo(target));
    }, 1000);
    return () => clearInterval(interval);
  }, [target]);

  // Viewer-local formatting, including the local timezone's short name so it's clear
  // which clock the time refers to.
  const formattedStart = scheduledStart
    ? new Date(scheduledStart).toLocaleString(undefined, {
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        timeZoneName: "short",
      })
    : null;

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
          padding: "var(--space-lg)",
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
          <div
            style={{
              width: 48,
              height: 48,
              borderRadius: "50%",
              border: "3px solid var(--accent-purple)",
              borderTopColor: "transparent",
              animation: "spin 1s linear infinite",
              margin: "0 auto var(--space-lg)",
            }}
          />
          <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
          <h2 style={{ margin: "0 0 var(--space-sm)", color: "var(--text-primary)" }}>
            {t("room.waitingForStart.title")}
          </h2>
          <p
            style={{
              color: "var(--text-secondary)",
              margin: "0 0 var(--space-lg)",
              fontSize: "0.9rem",
            }}
          >
            {formattedStart
              ? t("room.waitingForStart.scheduledFor", { time: formattedStart })
              : t("room.waitingForStart.message")}
          </p>

          {target &&
            (countdown ? (
              <div style={{ margin: "0 0 var(--space-xl)" }}>
                <div
                  style={{
                    fontSize: "0.7rem",
                    fontWeight: 600,
                    textTransform: "uppercase",
                    letterSpacing: "0.06em",
                    color: "var(--text-tertiary)",
                    marginBottom: "var(--space-sm)",
                  }}
                >
                  {t("room.waitingForStart.countdownLabel")}
                </div>
                <div
                  style={{
                    display: "flex",
                    justifyContent: "center",
                    gap: "var(--space-md)",
                    background: "var(--bg-tertiary)",
                    border: "1px solid var(--border-subtle)",
                    borderRadius: "var(--radius-md)",
                    padding: "var(--space-md) var(--space-lg)",
                  }}
                >
                  {countdown.days > 0 && (
                    <CountdownUnit value={countdown.days} label={t("room.countdown.days")} />
                  )}
                  <CountdownUnit value={countdown.hours} label={t("room.countdown.hours")} />
                  <CountdownUnit value={countdown.minutes} label={t("room.countdown.minutes")} />
                  {countdown.days === 0 && (
                    <CountdownUnit value={countdown.seconds} label={t("room.countdown.seconds")} />
                  )}
                </div>
              </div>
            ) : (
              <p
                style={{
                  color: "var(--text-secondary)",
                  margin: "0 0 var(--space-xl)",
                  fontSize: "0.9rem",
                }}
              >
                {t("room.waitingForStart.startingNow")}
              </p>
            ))}

          <p
            style={{
              color: "var(--text-tertiary)",
              margin: "0 0 var(--space-xl)",
              fontSize: "0.78rem",
            }}
          >
            {t("room.waitingForStart.earlyJoinHint")}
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
