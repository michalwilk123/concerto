"use client";

import * as React from "react";

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

export const DURATION_PRESETS = [30, 45, 60, 90, 120, 180] as const;

/** Unit suffixes for {@link formatDurationMinutes}; defaults to the English
 *  abbreviations so existing callers that don't pass translated units keep
 *  their current output byte-for-byte. */
interface DurationUnits {
  minute: string;
  hour: string;
}

const DEFAULT_UNITS: DurationUnits = { minute: "min", hour: "h" };

/**
 * 30 -> "30 min", 60 -> "1 h", 90 -> "1.5 h", 120 -> "2 h", 135 -> "2 h 15 min", 45 -> "45 min"
 */
export function formatDurationMinutes(
  minutes: number,
  units: DurationUnits = DEFAULT_UNITS,
): string {
  if (minutes < 60) return `${minutes} ${units.minute}`;
  if (minutes % 60 === 0) return `${minutes / 60} ${units.hour}`;

  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  if (remainder === 30) return `${hours}.5 ${units.hour}`;
  return `${hours} ${units.hour} ${remainder} ${units.minute}`;
}

interface DurationPickerProps {
  /** Minutes, integer 15..1440. The backend still accepts any value in that
   *  range (see MIN/MAX_DURATION_MINUTES in lib/services/calendar-service.ts)
   *  — only the UI is now preset-only. */
  value: number;
  onChange: (minutes: number) => void;
  id?: string;
  /** Accessible name for the select trigger. Defaults to English "Duration". */
  ariaLabel?: string;
  /** Translated min/hour suffixes, forwarded to {@link formatDurationMinutes} for the
   *  option labels. Defaults to the English abbreviations. */
  units?: DurationUnits;
}

/**
 * Dropdown of duration presets (30 min / 45 min / 1 h / 1.5 h / 2 h / 3 h). If `value` doesn't
 * match a preset (e.g. an older event/meeting saved with a since-removed custom duration), it's
 * added as an extra option at its sorted position so loading it for editing never silently
 * changes the stored duration.
 */
export function DurationPicker({
  value,
  onChange,
  id,
  ariaLabel = "Duration",
  units,
}: DurationPickerProps) {
  const options = React.useMemo(() => {
    if ((DURATION_PRESETS as readonly number[]).includes(value)) return DURATION_PRESETS;
    return [...DURATION_PRESETS, value].sort((a, b) => a - b);
  }, [value]);

  return (
    <Select value={String(value)} onValueChange={(v) => onChange(Number(v))}>
      <SelectTrigger id={id} className="w-full" aria-label={ariaLabel}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((minutes) => (
          <SelectItem key={minutes} value={String(minutes)}>
            {formatDurationMinutes(minutes, units)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
