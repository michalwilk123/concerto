"use client";

import { CalendarClock } from "lucide-react";
import { ButtonGroup, type ButtonGroupItem } from "@/components/ui/button-group";
import { Modal } from "@/components/ui/modal";
import { useTranslation } from "@/hooks/useTranslation";
import type { EditScope } from "./types";

interface EditScopeDialogProps {
  open: boolean;
  /** Which action the resolved scope will be used for — only changes the copy. */
  purpose: "edit" | "delete";
  onResolve: (scope: EditScope) => void;
  onCancel: () => void;
}

// Asks "this event / this and following / all events" before a scoped edit or
// delete on a recurring occurrence — modeled on ConfirmDialog.tsx's structure
// but with three choices instead of confirm/cancel.
export function EditScopeDialog({ open, purpose, onResolve, onCancel }: EditScopeDialogProps) {
  const { t } = useTranslation();

  const options: ButtonGroupItem[] = [
    { id: "this", label: t("calendar.scope.this"), onClick: () => onResolve("this") },
    {
      id: "following",
      label: t("calendar.scope.following"),
      onClick: () => onResolve("following"),
    },
    {
      id: "all",
      label: t("calendar.scope.all"),
      tone: purpose === "delete" ? "danger" : "neutral",
      onClick: () => onResolve("all"),
    },
  ];

  return (
    <Modal open={open} onClose={onCancel} maxWidth={380}>
      <div
        style={{
          padding: "var(--space-xl) var(--space-xl) var(--space-lg)",
          display: "flex",
          gap: "var(--space-lg)",
          alignItems: "flex-start",
        }}
      >
        <div
          style={{
            width: 40,
            height: 40,
            borderRadius: "var(--radius-md)",
            background: "color-mix(in srgb, var(--accent-purple) 12%, transparent)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
          }}
        >
          <CalendarClock size={20} style={{ color: "var(--accent-purple)" }} />
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <h3
            style={{
              margin: 0,
              fontSize: "0.95rem",
              fontWeight: 600,
              color: "var(--text-primary)",
              letterSpacing: "-0.01em",
            }}
          >
            {purpose === "delete" ? t("calendar.scope.titleDelete") : t("calendar.scope.title")}
          </h3>
        </div>
      </div>

      <div style={{ padding: "var(--space-md) var(--space-xl) var(--space-xl)" }}>
        <ButtonGroup
          variant="nav"
          orientation="vertical"
          collapse="never"
          items={options}
          className="mb-3"
        />
        <ButtonGroup
          variant="toolbar"
          size="sm"
          items={[{ id: "cancel", label: t("calendar.scope.cancel"), onClick: onCancel }]}
          className="justify-end"
        />
      </div>
    </Modal>
  );
}
