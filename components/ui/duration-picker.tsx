"use client";

import * as React from "react";

import { ButtonGroup, type ButtonGroupItem } from "@/components/ui/button-group";
import { TextInput } from "@/components/ui/text-input";

export const DURATION_PRESETS = [30, 45, 60, 90, 120, 180] as const;

const PRESET_SET = new Set<number>(DURATION_PRESETS);

const MIN_MINUTES = 15;
const MAX_MINUTES = 1440;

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
  /** Minutes, integer 15..1440. */
  value: number;
  onChange: (minutes: number) => void;
  id?: string;
  /** Label for the "reveal a numeric input" choice. Defaults to English "Custom" —
   *  components/ui/* primitives never import t() themselves, so callers pass their
   *  own translated string. */
  customLabel?: string;
  /** Accessible name for the preset button group. Defaults to English "Duration". */
  ariaLabel?: string;
  /** Translated min/hour suffixes, forwarded to {@link formatDurationMinutes} for the
   *  preset labels. Defaults to the English abbreviations. */
  units?: DurationUnits;
}

/**
 * Row of duration presets (30 min / 45 min / 1 h / 1.5 h / 2 h / 3 h) plus a "Custom" choice that
 * reveals a numeric input. Built on ButtonGroup's `segmented` variant, which already supports
 * controlled single-select via `activeId` + `onSelect`.
 */
export function DurationPicker({
  value,
  onChange,
  id,
  customLabel = "Custom",
  ariaLabel = "Duration",
  units,
}: DurationPickerProps) {
  const isPreset = PRESET_SET.has(value);
  const [explicitCustom, setExplicitCustom] = React.useState(false);
  const showCustom = explicitCustom || !isPreset;

  const [draft, setDraft] = React.useState(() => String(value));
  React.useEffect(() => {
    setDraft(String(value));
  }, [value]);

  const items: ButtonGroupItem[] = [
    ...DURATION_PRESETS.map((preset) => ({
      id: String(preset),
      label: formatDurationMinutes(preset, units),
    })),
    { id: "custom", label: customLabel },
  ];

  const activeId = showCustom ? "custom" : String(value);

  const handleSelect = (selectedId: string) => {
    if (selectedId === "custom") {
      setExplicitCustom(true);
      return;
    }
    setExplicitCustom(false);
    onChange(Number(selectedId));
  };

  const commitCustomValue = (raw: string) => {
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed)) {
      setDraft(String(value));
      return;
    }
    const clamped = Math.min(MAX_MINUTES, Math.max(MIN_MINUTES, parsed));
    setDraft(String(clamped));
    onChange(clamped);
  };

  return (
    <div id={id} className="flex flex-col gap-2">
      <ButtonGroup
        items={items}
        variant="segmented"
        size="sm"
        activeId={activeId}
        onSelect={handleSelect}
        aria-label={ariaLabel}
      />
      {showCustom && (
        <TextInput
          type="number"
          min={MIN_MINUTES}
          max={MAX_MINUTES}
          step={5}
          value={draft}
          onChange={(e) => {
            const raw = e.target.value;
            setDraft(raw);
            if (raw === "") return;
            const parsed = Number.parseInt(raw, 10);
            if (Number.isFinite(parsed)) onChange(parsed);
          }}
          onBlur={(e) => commitCustomValue(e.target.value)}
          style={{ width: 120 }}
        />
      )}
    </div>
  );
}
