"use client";

import { AlertTriangle } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { ButtonGroup } from "@/components/ui/button-group";
import { DataTableShell } from "@/components/ui/data-table-shell";
import { EmptyState } from "@/components/ui/empty-state";
import { EntityGridRow } from "@/components/ui/entity-list-row";
import { InlineErrorBanner } from "@/components/ui/inline-error-banner";
import { Typography } from "@/components/ui/typography";
import { useTranslation } from "@/hooks/useTranslation";
import { monitoringApi, type OperationalErrorRow } from "@/lib/api-client";
import { MonitoringHealthStrip } from "./MonitoringHealthStrip";
import { MANAGE_TABLE_MAX_WIDTH, MANAGE_TABLE_MIN_WIDTH } from "./table-layout";

// Admin-only "is the app actually healthy" view — see lib/observability.ts's
// `captureError` (the write side) and app/api/monitoring/errors/route.ts (the
// read/resolve side this talks to). Deliberately one flat table, no
// per-error detail modal: the owner asked for monitoring to exist and be
// checkable, not a full incident-management UI.
const MONITORING_TABLE_COLUMNS = "180px 90px 260px 70px 1fr 100px";
const MONITORING_TABLE_MIN_WIDTH = MANAGE_TABLE_MIN_WIDTH;
const MONITORING_TABLE_MAX_WIDTH = MANAGE_TABLE_MAX_WIDTH;

const SEVERITY_COLORS: Record<string, string> = {
  fatal: "linear-gradient(135deg, #ef4444, #b91c1c)",
  error: "linear-gradient(135deg, #f97316, #c2410c)",
  warning: "linear-gradient(135deg, #eab308, #a16207)",
};

function formatTimestamp(value: string): string {
  return new Date(value).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

interface MonitoringTableProps {
  refreshKey: number;
}

export function MonitoringTable({ refreshKey }: MonitoringTableProps) {
  const { t } = useTranslation();
  const [errors, setErrors] = useState<OperationalErrorRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [resolvingId, setResolvingId] = useState<number | null>(null);
  const [localRefresh, setLocalRefresh] = useState(0);

  const fetchErrors = useCallback(async () => {
    setError(null);
    try {
      const res = await monitoringApi.listErrors();
      setErrors(res.errors);
    } catch (e) {
      setError(e instanceof Error ? e.message : t("monitoring.loadFailed"));
    }
  }, [t]);

  useEffect(() => {
    void refreshKey;
    void localRefresh;
    fetchErrors();
  }, [fetchErrors, refreshKey, localRefresh]);

  const handleResolve = async (id: number) => {
    setResolvingId(id);
    try {
      await monitoringApi.resolve([id]);
      setLocalRefresh((k) => k + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : t("monitoring.resolveFailed"));
    } finally {
      setResolvingId(null);
    }
  };

  return (
    <div>
      <div style={{ margin: "0 auto 20px", maxWidth: MONITORING_TABLE_MAX_WIDTH }}>
        <MonitoringHealthStrip />
        <Typography as="p" variant="bodySm" tone="tertiary" style={{ margin: 0 }}>
          {t("monitoring.subtitle")}
        </Typography>
      </div>

      {error && <InlineErrorBanner message={error} onDismiss={() => setError(null)} />}

      <DataTableShell
        name="monitoring"
        headers={[
          t("monitoring.colSeen"),
          t("monitoring.colSeverity"),
          t("monitoring.colSourceEvent"),
          t("monitoring.colCount"),
          t("monitoring.colMessage"),
          t("monitoring.colActions"),
        ]}
        headerLabels={[
          t("monitoring.colSeen"),
          t("monitoring.colSeverity"),
          t("monitoring.colSourceEvent"),
          t("monitoring.colCount"),
          t("monitoring.colMessage"),
          t("monitoring.colActions"),
        ]}
        columns={MONITORING_TABLE_COLUMNS}
        minTableWidth={MONITORING_TABLE_MIN_WIDTH}
        containerStyle={{ maxWidth: MONITORING_TABLE_MAX_WIDTH, margin: "0 auto" }}
        isLoading={errors === null}
        hasRows={(errors?.length ?? 0) > 0}
        emptyState={
          <EmptyState
            icon={<AlertTriangle size={32} />}
            title={t("monitoring.emptyTitle")}
            subtitle={t("monitoring.emptySubtitle")}
            padding="48px 20px"
          />
        }
      >
        {(errors ?? []).map((row, i) => (
          <EntityGridRow
            key={row.id}
            columns={MONITORING_TABLE_COLUMNS}
            isLast={i === (errors?.length ?? 0) - 1}
          >
            <div style={{ fontSize: "0.78rem", color: "var(--text-tertiary)" }}>
              <div>Last: {formatTimestamp(row.lastSeenAt)}</div>
              <div>First: {formatTimestamp(row.firstSeenAt)}</div>
            </div>

            <div>
              <Badge
                label={row.severity}
                color={SEVERITY_COLORS[row.severity] || SEVERITY_COLORS.error}
              />
            </div>

            <div style={{ minWidth: 0 }}>
              <Typography
                variant="body"
                weight={500}
                truncate
                style={{ display: "block" }}
                title={`${row.source} — ${row.event}`}
              >
                {row.source}
              </Typography>
              <Typography
                variant="meta"
                tone="tertiary"
                truncate
                style={{ display: "block", marginTop: 2 }}
              >
                {row.event}
                {row.groupId ? ` · group ${row.groupId}` : ""}
                {row.meetingId ? ` · meeting ${row.meetingId}` : ""}
                {row.audioId ? ` · audio ${row.audioId}` : ""}
                {row.userId ? ` · user ${row.userId}` : ""}
              </Typography>
            </div>

            <span style={{ fontSize: "0.84rem", fontWeight: 600, color: "var(--text-primary)" }}>
              {row.occurrenceCount}
            </span>

            <span
              title={`${row.message}\n${JSON.stringify({ groupId: row.groupId, meetingId: row.meetingId, audioId: row.audioId, userId: row.userId, requestId: row.requestId, context: row.context }, null, 2)}`}
              style={{
                fontSize: "0.8rem",
                color: "var(--text-secondary)",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {row.message}
            </span>

            <div style={{ display: "flex", justifyContent: "flex-start" }}>
              <ButtonGroup
                variant="toolbar"
                size="sm"
                aria-label={t("monitoring.resolve")}
                items={[
                  {
                    id: "resolve",
                    label:
                      resolvingId === row.id ? t("monitoring.resolving") : t("monitoring.resolve"),
                    quiet: true,
                    disabled: resolvingId === row.id,
                    onClick: () => handleResolve(row.id),
                  },
                ]}
              />
            </div>
          </EntityGridRow>
        ))}
      </DataTableShell>
    </div>
  );
}
