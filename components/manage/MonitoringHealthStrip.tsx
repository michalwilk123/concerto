"use client";

import { useCallback, useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Typography } from "@/components/ui/typography";
import { useTranslation } from "@/hooks/useTranslation";
import { monitoringApi, type SubsystemHeartbeatRow } from "@/lib/api-client";

// Simple health strip atop the admin Monitoring tab — shows the
// recording-sweep subsystem_heartbeat row (see lib/observability.ts /
// app/api/monitoring/heartbeat/route.ts). Thresholds mirrored from
// app/api/health/route.ts purely for display; this component never gates
// access, it only reports what that route already decides.
const BOOT_GRACE_MS = 60_000;
const SWEEP_STALE_MS = 45_000;
const POLL_MS = 30_000;

type HealthState = "healthy" | "stale" | "booting" | "missing";

function formatAge(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  return `${hours}h`;
}

export function MonitoringHealthStrip() {
  const { t } = useTranslation();
  const [row, setRow] = useState<SubsystemHeartbeatRow | null>(null);
  const [error, setError] = useState<string | null>(null);

  const fetchHeartbeat = useCallback(async () => {
    try {
      const res = await monitoringApi.getHeartbeat();
      setRow(res.heartbeat);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : t("monitoring.healthLoadFailed"));
    }
  }, [t]);

  useEffect(() => {
    fetchHeartbeat();
    const id = setInterval(fetchHeartbeat, POLL_MS);
    return () => clearInterval(id);
  }, [fetchHeartbeat]);

  let state: HealthState = "missing";
  let ageLabel: string | null = null;

  if (row) {
    const now = Date.now();
    const startedMs = new Date(row.processStartedAt).getTime();
    if (now - startedMs < BOOT_GRACE_MS) {
      state = "booting";
    } else if (row.lastSuccessAt) {
      const successMs = new Date(row.lastSuccessAt).getTime();
      ageLabel = formatAge(now - successMs);
      state = now - successMs > SWEEP_STALE_MS ? "stale" : "healthy";
    } else {
      state = "stale";
    }
  }

  const stateMeta: Record<HealthState, { label: string; color: string }> = {
    healthy: {
      label: t("monitoring.healthHealthy"),
      color: "linear-gradient(135deg, #22c55e, #15803d)",
    },
    stale: {
      label: t("monitoring.healthStale"),
      color: "linear-gradient(135deg, #ef4444, #b91c1c)",
    },
    booting: {
      label: t("monitoring.healthBooting"),
      color: "linear-gradient(135deg, #3b82f6, #1d4ed8)",
    },
    missing: {
      label: t("monitoring.healthMissing"),
      color: "linear-gradient(135deg, #6b7280, #374151)",
    },
  };

  const meta = stateMeta[state];
  const detail = error
    ? error
    : row?.lastSuccessAt
      ? t("monitoring.healthLastSuccess", { age: ageLabel ?? "?" })
      : t("monitoring.healthNoRuns");

  return (
    <Card
      padding="sm"
      style={{
        display: "flex",
        alignItems: "center",
        gap: 12,
        marginBottom: 20,
      }}
    >
      <Badge label={meta.label} color={error ? stateMeta.missing.color : meta.color} />
      <Typography as="span" variant="bodySm" tone="secondary">
        {t("monitoring.healthSubsystemLabel")}
        {" — "}
        {detail}
      </Typography>
    </Card>
  );
}
