"use client";

import { ChevronDown, ChevronUp } from "lucide-react";

interface SortHeaderProps<TField extends string> {
  label: string;
  field: TField;
  currentField: TField;
  currentDir: "asc" | "desc";
  onSort: (field: TField) => void;
}

/** Shared interactive label for sortable data-table columns. */
export function SortHeader<TField extends string>({
  label,
  field,
  currentField,
  currentDir,
  onSort,
}: SortHeaderProps<TField>) {
  const isActive = field === currentField;

  return (
    <button
      type="button"
      onClick={() => onSort(field)}
      style={{
        background: "none",
        border: "none",
        padding: 0,
        cursor: "pointer",
        display: "inline-flex",
        alignItems: "center",
        gap: 3,
        color: isActive ? "var(--text-primary)" : "inherit",
        fontWeight: isActive ? 600 : "inherit",
        fontSize: "inherit",
      }}
    >
      {label}
      {isActive && (currentDir === "asc" ? <ChevronUp size={12} /> : <ChevronDown size={12} />)}
    </button>
  );
}
