import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, RefreshControl, SectionList, StyleSheet, View } from "react-native";
import { Calendar, type DateData } from "react-native-calendars";
import { EventDetailModal } from "@/components/calendar/EventDetailModal";
import { Card } from "@/components/ui/Card";
import { Typography } from "@/components/ui/Typography";
import { colors, fontFamily, spacing } from "@/constants/theme";
import { calendarApi } from "@/lib/api";
import { colorForOccurrence } from "@/lib/calendar-colors";
import {
  coveredDayKeys,
  findAgendaSectionIndex,
  formatDayKey,
  formatTimeLocal,
  getMonthWindow,
  occurrenceStartDayKey,
  pad2,
  startedPrefix,
  untilSuffix,
} from "@/lib/calendar-utils";
import type { CalendarOccurrence } from "@/lib/types";

interface DayMarking {
  marked?: boolean;
  selected?: boolean;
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
  const [{ year, month }, setVisibleMonth] = useState(todayParts);
  const [occurrences, setOccurrences] = useState<CalendarOccurrence[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<CalendarOccurrence | null>(null);
  const [selectedDay, setSelectedDay] = useState<{ dayKey: string } | null>(null);
  const listRef = useRef<SectionList<CalendarOccurrence, AgendaSection>>(null);
  const pendingScrollRef = useRef<{ sectionIndex: number; itemIndex: number } | null>(null);

  const window = useMemo(() => getMonthWindow(year, month), [year, month]);

  // Stale-response guard: a request only applies its result if it's still
  // the most recently issued one when it resolves. Without this, switching
  // months while a slow request from the previous month is still in flight
  // can let the stale response overwrite
  // the newer one's data. Same intent as stores/file-manager-store.ts's
  // isCurrentRequest, adapted to a component-local ref since this state
  // isn't a shared store. Covers both the normal load and pull-to-refresh
  // paths, since both go through this same `load()`.
  const requestIdRef = useRef(0);

  const load = useCallback(
    async (opts?: { refresh?: boolean }) => {
      const requestId = ++requestIdRef.current;
      if (opts?.refresh) setIsRefreshing(true);
      else setIsLoading(true);
      setError(null);
      try {
        const data = await calendarApi.fetchFeed(window.from, window.to);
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
    [window],
  );

  // Refetch when the visible month changes.
  useEffect(() => {
    void load();
  }, [load]);

  const handleMonthChange = useCallback((date: DateData) => {
    setVisibleMonth({ year: date.year, month: date.month });
    pendingScrollRef.current = null;
  }, []);

  const markedDates = useMemo(() => {
    const marked: Record<string, DayMarking> = {};
    for (const occ of occurrences) {
      const color = colorForOccurrence(occ).bg;
      for (const day of coveredDayKeys(occ, window.from, window.to)) {
        const entry = marked[day] ?? { marked: true, dots: [] };
        // Dedupe dots per day by color (not by event) — several events on
        // the same day sharing a color still show as one dot for that color.
        if (!entry.dots?.some((d) => d.key === color)) {
          entry.dots = [...(entry.dots ?? []), { key: color, color }];
        }
        marked[day] = entry;
      }
    }
    if (selectedDay) {
      marked[selectedDay.dayKey] = { ...(marked[selectedDay.dayKey] ?? {}), selected: true };
    }
    return marked;
  }, [occurrences, selectedDay, window]);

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

  const scrollToDay = useCallback(
    (dayKey: string) => {
      const sectionIndex = findAgendaSectionIndex(
        sections.map((section) => section.title),
        dayKey,
      );
      if (sectionIndex === -1) {
        pendingScrollRef.current = null;
        listRef.current?.getScrollResponder()?.scrollToEnd({ animated: true });
        return;
      }

      const location = { sectionIndex, itemIndex: 0 };
      pendingScrollRef.current = location;
      listRef.current?.scrollToLocation({ ...location, animated: true, viewPosition: 0 });
    },
    [sections],
  );

  const handleDayPress = useCallback((date: DateData) => {
    setSelectedDay({ dayKey: date.dateString });
  }, []);

  useEffect(() => {
    const visibleMonthPrefix = `${year}-${pad2(month)}`;
    if (!selectedDay?.dayKey.startsWith(visibleMonthPrefix) || isLoading) return;

    const frame = requestAnimationFrame(() => scrollToDay(selectedDay.dayKey));
    return () => cancelAnimationFrame(frame);
  }, [isLoading, month, scrollToDay, selectedDay, year]);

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
        firstDay={1}
        onDayPress={handleDayPress}
        onMonthChange={handleMonthChange}
        markedDates={markedDates}
        markingType="multi-dot"
        theme={calendarTheme}
        style={styles.calendar}
      />

      <View style={styles.eventsHeader}>
        <Typography variant="titleMd">Events</Typography>
      </View>

      <SectionList
        ref={listRef}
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
          const subtitle = started
            ? [started, until].filter(Boolean).join(" · ")
            : until
              ? `${formatTimeLocal(item.start)} · ${until}`
              : formatTimeLocal(item.start);
          const subtitleWithGroup = `${subtitle} · ${item.groupName}`;
          return (
            <Card interactive padding="md" onPress={() => setSelected(item)} style={styles.row}>
              <View style={[styles.dot, { backgroundColor: colorForOccurrence(item).bg }]} />
              <View style={styles.rowBody}>
                <Typography variant="body" weight="semibold" numberOfLines={1}>
                  {item.title}
                </Typography>
                <Typography variant="caption" tone="tertiary" numberOfLines={1}>
                  {subtitleWithGroup}
                </Typography>
              </View>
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
        onScrollToIndexFailed={({ index, averageItemLength }) => {
          listRef.current?.getScrollResponder()?.scrollTo({
            y: Math.max(0, index - 1) * averageItemLength,
            animated: false,
          });
          setTimeout(() => {
            const location = pendingScrollRef.current;
            if (location) {
              listRef.current?.scrollToLocation({
                ...location,
                animated: true,
                viewPosition: 0,
              });
            }
          }, 50);
        }}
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
  eventsHeader: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.lg,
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
