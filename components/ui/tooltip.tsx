"use client";

import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import { HelpCircle } from "lucide-react";
import * as React from "react";

import { useThemeScopeAppearance } from "@/components/ThemeScope";
import { cn } from "@/lib/utils";

/**
 * Shared floating-panel surface tokens — z-index/rounding/border/background/text-color/shadow —
 * reused by any Radix "floating content" primitive (tooltip, hover card, etc.) that wants the same
 * elevated-surface look as SelectContent (components/ui/select.tsx). Deliberately excludes sizing
 * (max-w/padding) and motion (animate-in/out) classes, since those vary per consumer — each caller
 * composes this with its own extras via `cn(floatingSurfaceClass, "...")`.
 */
export const floatingSurfaceClass = cn(
  "z-50 rounded-[var(--radius-md)] border border-[var(--border-default)]",
  "bg-[var(--bg-secondary)] text-[var(--text-primary)] shadow-xl",
);

const tooltipContentClass = cn(
  floatingSurfaceClass,
  "max-w-xs px-3 py-2 text-sm",
  "animate-in fade-in-0 zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95",
);

interface TooltipProps {
  content: React.ReactNode;
  side?: "top" | "bottom" | "left" | "right";
  children: React.ReactNode;
}

/** Simple hover/focus tooltip. Each instance owns its own Provider, so it works standalone anywhere. */
export function Tooltip({ content, side = "top", children }: TooltipProps) {
  const scopedAppearance = useThemeScopeAppearance();

  return (
    <TooltipPrimitive.Provider delayDuration={200}>
      <TooltipPrimitive.Root>
        <TooltipPrimitive.Trigger asChild>{children}</TooltipPrimitive.Trigger>
        <TooltipPrimitive.Portal>
          <TooltipPrimitive.Content
            side={side}
            sideOffset={6}
            className={tooltipContentClass}
            data-theme-scope={scopedAppearance}
          >
            {content}
          </TooltipPrimitive.Content>
        </TooltipPrimitive.Portal>
      </TooltipPrimitive.Root>
    </TooltipPrimitive.Provider>
  );
}

interface HelpTipProps {
  /** Accessible name, e.g. "About recurrence". */
  label: string;
  /** The explanation shown in the tooltip. */
  content: React.ReactNode;
  side?: "top" | "bottom" | "left" | "right";
}

/**
 * Small inline "?" trigger that explains a nearby field. Built on the same tooltip primitive as
 * `Tooltip`, but keeps its own controlled `open` state — Radix tooltips don't open on tap, so a
 * click on the trigger also toggles the tooltip open for touch devices, while hover/focus keep
 * working via Radix's own handlers.
 */
export function HelpTip({ label, content, side = "top" }: HelpTipProps) {
  const [open, setOpen] = React.useState(false);
  const scopedAppearance = useThemeScopeAppearance();

  return (
    <TooltipPrimitive.Provider delayDuration={200}>
      <TooltipPrimitive.Root open={open} onOpenChange={setOpen}>
        <TooltipPrimitive.Trigger asChild>
          <button
            type="button"
            aria-label={label}
            tabIndex={0}
            onClick={() => setOpen((o) => !o)}
            className={cn(
              "inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full",
              "text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
            )}
          >
            <HelpCircle size={14} aria-hidden="true" />
          </button>
        </TooltipPrimitive.Trigger>
        <TooltipPrimitive.Portal>
          <TooltipPrimitive.Content
            side={side}
            sideOffset={6}
            className={tooltipContentClass}
            data-theme-scope={scopedAppearance}
          >
            {content}
          </TooltipPrimitive.Content>
        </TooltipPrimitive.Portal>
      </TooltipPrimitive.Root>
    </TooltipPrimitive.Provider>
  );
}
