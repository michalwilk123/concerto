import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, RefreshControl, SectionList, StyleSheet, View } from "react-native";
import { Calendar, type DateData } from "react-native-calendars";
import { EventDetailModal } from "@/components/calendar/EventDetailModal";
import { Badge } from "@/components/ui/Badge";
import { Card } from "@/components/ui/Card";
import { Typography } from "@/components/ui/Typography";
import { colors, fontFamily, spacing } from "@/constants/theme";
import { calendarApi } from "@/lib/api";
import { colorForSource } from "@/lib/calendar-colors";
import {
  coveredDayKeys,
  formatDayKey,
  formatTimeLocal,
  getMonthWindow,
  occurrenceStartDayKey,
  pad2,
  startedPrefix,
  untilSuffix,
} from "@/lib/calendar-utils";
import type { CalendarOccurrence } from "@/lib/types";
import { useGroupsStore } from "@/stores/groups-store";

interface DayMarking {
  marked?: boolean;
  dots?: { key: string; color: string }[];
}

interface AgendaSection {
  title: string; // day key "YYYY-MM-DD"
  data: CalendarOccurrence[];
}

function todayParts() {
  const now = new Date();
  return { year: now.getFullYear(), month: now.getMonth() + 1 };
}

export default function CalendarScreen() {
  const selectedGroupId = useGroupsStore((s) => s.selectedGroupId);

  const [{ year, month }, setVisibleMonth] = useState(todayParts);
  const [occurrences, setOccurrences] = useState<CalendarOccurrence[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<CalendarOccurrence | null>(null);

  const window = useMemo(() => getMonthWindow(year, month), [year, month]);

  // Stale-response guard: a request only applies its result if it's still
  // the most recently issued one when it resolves. Without this, switching
  // groups (or months) while a slow request from the previous
  // group/month is still in flight can let the stale response overwrite
  // the newer one's data. Same intent as stores/file-manager-store.ts's
  // isCurrentRequest, adapted to a component-local ref since this state
  // isn't a shared store. Covers both the normal load and pull-to-refresh
  // paths, since both go through this same `load()`.
  const requestIdRef = useRef(0);

  const load = useCallback(
    async (opts?: { refresh?: boolean }) => {
      if (!selectedGroupId) return;
      const requestId = ++requestIdRef.current;
      if (opts?.refresh) setIsRefreshing(true);
      else setIsLoading(true);
      setError(null);
      try {
        const data = await calendarApi.fetchFeed(selectedGroupId, window.from, window.to);
        if (requestId !== requestIdRef.current) return; // superseded — drop it
        setOccurrences(data);
      } catch (e: any) {
        if (requestId !== requestIdRef.current) return; // superseded — drop it
        setError(e.message ?? "Failed to load calendar");
      } finally {
        if (requestId === requestIdRef.current) {
          if (opts?.refresh) setIsRefreshing(false);
          else setIsLoading(false);
        }
      }
    },
    [selectedGroupId, window],
  );

  // Refetch on group change and on month change (load already depends on both).
  useEffect(() => {
    void load();
  }, [load]);

  const handleMonthChange = useCallback((date: DateData) => {
    setVisibleMonth({ year: date.year, month: date.month });
  }, []);

  const markedDates = useMemo(() => {
    const marked: Record<string, DayMarking> = {};
    for (const occ of occurrences) {
      const color = colorForSource(occ.source);
      for (const day of coveredDayKeys(occ, window.from, window.to)) {
        const entry = marked[day] ?? { marked: true, dots: [] };
        if (!entry.dots?.some((d) => d.key === occ.source)) {
          entry.dots = [...(entry.dots ?? []), { key: occ.source, color }];
        }
        marked[day] = entry;
      }
    }
    return marked;
  }, [occurrences, window]);

  const sections = useMemo<AgendaSection[]>(() => {
    const monthPrefix = `${year}-${pad2(month)}`;
    const byDay = new Map<string, CalendarOccurrence[]>();
    for (const occ of occurrences) {
      // Bucket by start day when the occurrence starts inside the visible
      // month (unchanged from before). A multi-day occurrence that STARTED
      // in a previous month but still covers part of this one used to be
      // dropped entirely here (B2) — it never appeared in the agenda even
      // though its dots showed on the grid. Fix: fall back to its covered
      // days (same window already used for the grid's dots) and, if any of
      // those land in the visible month, bucket it under the earliest one.
      // startedPrefix() then renders a "started <date>" label for that case.
      const startKey = occurrenceStartDayKey(occ);
      let dayKey = startKey;
      if (!dayKey.startsWith(monthPrefix)) {
        const covered = coveredDayKeys(occ, window.from, window.to);
        const firstVisibleDay = covered.find((d) => d.startsWith(monthPrefix));
        if (!firstVisibleDay) continue;
        dayKey = firstVisibleDay;
      }
      const list = byDay.get(dayKey);
      if (list) list.push(occ);
      else byDay.set(dayKey, [occ]);
    }
    return Array.from(byDay.entries())
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([title, data]) => ({ title, data }));
  }, [occurrences, year, month, window]);

  if (!selectedGroupId) {
    return (
      <View style={styles.empty}>
        <Typography variant="titleMd" tone="secondary">
          No group selected
        </Typography>
        <Typography variant="body" tone="tertiary" style={styles.emptySub}>
          Open the sidebar to select a group
        </Typography>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      {error && (
        <View style={styles.errorBar}>
          <Typography variant="bodySm" tone="danger" style={styles.errorText}>
            {error}
          </Typography>
        </View>
      )}

      <Calendar
        current={`${year}-${pad2(month)}-01`}
        onMonthChange={handleMonthChange}
        markedDates={markedDates}
        markingType="multi-dot"
        theme={calendarTheme}
        style={styles.calendar}
      />

      <SectionList
        sections={sections}
        keyExtractor={(item) => `${item.eventId}:${item.occurrenceStart}`}
        renderSectionHeader={({ section }) => (
          <View style={styles.sectionHeader}>
            <Typography variant="overline" tone="tertiary">
              {formatDayKey(section.title)}
            </Typography>
          </View>
        )}
        renderItem={({ item, section }) => {
          const started = startedPrefix(item, section.title);
          const until = untilSuffix(item);
          const subtitle = item.isAllDay
            ? [started, until].filter(Boolean).join(" · ") || "All day"
            : started
              ? [started, until].filter(Boolean).join(" · ")
              : until
                ? `${formatTimeLocal(item.start)} · ${until}`
                : formatTimeLocal(item.start);
          return (
            <Card interactive padding="md" onPress={() => setSelected(item)} style={styles.row}>
              <View style={[styles.dot, { backgroundColor: colorForSource(item.source) }]} />
              <View style={styles.rowBody}>
                <Typography variant="body" weight="semibold" numberOfLines={1}>
                  {item.title}
                </Typography>
                <Typography variant="caption" tone="tertiary" numberOfLines={1}>
                  {subtitle}
                </Typography>
              </View>
              {item.isAllDay && <Badge label="All day" tone="neutral" />}
            </Card>
          );
        }}
        contentContainerStyle={sections.length === 0 ? styles.emptyList : styles.list}
        refreshControl={
          <RefreshControl
            refreshing={isRefreshing}
            onRefresh={() => void load({ refresh: true })}
            tintColor={colors.accentPurple}
          />
        }
        ListEmptyComponent={
          isLoading ? (
            <ActivityIndicator color={colors.accentPurple} size="large" style={{ marginTop: 24 }} />
          ) : (
            <View style={styles.empty}>
              <Typography variant="titleMd" tone="secondary">
                No events this month
              </Typography>
              <Typography variant="body" tone="tertiary" style={styles.emptySub}>
                Pull down to refresh
              </Typography>
            </View>
          )
        }
        stickySectionHeadersEnabled={false}
      />

      <EventDetailModal occurrence={selected} onClose={() => setSelected(null)} />
    </View>
  );
}

const calendarTheme = {
  calendarBackground: colors.bgSecondary,
  textSectionTitleColor: colors.textTertiary,
  dayTextColor: colors.textPrimary,
  textDisabledColor: colors.textTertiary,
  monthTextColor: colors.textPrimary,
  arrowColor: colors.accentPurple,
  todayTextColor: colors.accentPurple,
  selectedDayBackgroundColor: colors.accentPurple,
  selectedDayTextColor: "#fff",
  dotColor: colors.accentPurple,
  textDayFontFamily: fontFamily.regular,
  textMonthFontFamily: fontFamily.semibold,
  textDayHeaderFontFamily: fontFamily.medium,
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.bgPrimary,
  },
  calendar: {
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSubtle,
  },
  list: {
    padding: spacing.lg,
    gap: spacing.sm,
  },
  emptyList: {
    flexGrow: 1,
  },
  sectionHeader: {
    backgroundColor: colors.bgPrimary,
    paddingTop: spacing.md,
    paddingBottom: spacing.xs,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    marginBottom: spacing.sm,
  },
  dot: {
    width: 10,
    height: 10,
    borderRadius: 5,
  },
  rowBody: {
    flex: 1,
    marginRight: spacing.sm,
  },
  empty: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    backgroundColor: colors.bgPrimary,
  },
  emptySub: {
    marginTop: spacing.xs,
  },
  errorBar: {
    backgroundColor: "rgba(229, 57, 53, 0.15)",
    padding: spacing.md,
  },
  errorText: {
    textAlign: "center",
  },
});
