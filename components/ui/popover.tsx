"use client";

import * as PopoverPrimitive from "@radix-ui/react-popover";
import * as React from "react";

import { floatingSurfaceClass } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

/**
 * Thin themed wrapper around @radix-ui/react-popover, mirroring the
 * forwardRef / re-export conventions of components/ui/select.tsx. Reuses
 * floatingSurfaceClass (components/ui/tooltip.tsx) for the content surface so
 * it matches Select/Tooltip's elevated-surface look (bg/border/radius/shadow
 * tokens) for free in both light and dark themes.
 */

const Popover = PopoverPrimitive.Root;
const PopoverTrigger = PopoverPrimitive.Trigger;
const PopoverAnchor = PopoverPrimitive.Anchor;
const PopoverClose = PopoverPrimitive.Close;

const PopoverContent = React.forwardRef<
  React.ComponentRef<typeof PopoverPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Content>
>(({ className, align = "start", sideOffset = 6, onClick, ...props }, ref) => (
  <PopoverPrimitive.Portal>
    <PopoverPrimitive.Content
      ref={ref}
      align={align}
      sideOffset={sideOffset}
      className={cn(
        floatingSurfaceClass,
        // floatingSurfaceClass's z-50 isn't enough here: Popover is opened
        // from inside components/ui/modal.tsx, which uses an inline
        // `zIndex: 3000` — match SelectContent's z-[9999] (components/ui/
        // select.tsx) so the calendar popover isn't clipped/hidden behind
        // the modal card (see calendar_datepicker_decision.md §4.8's
        // "Popover vs. Modal's own overflow/scroll container" risk note).
        "z-[9999] w-auto p-3 outline-none",
        "data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2",
        className,
      )}
      // Radix Portals preserve React-tree event bubbling regardless of DOM
      // position (see https://react.dev/reference/react-dom/createPortal —
      // "an event fired from inside a portal will propagate to ancestors in
      // the containing React tree"). Since this content is portaled to
      // document.body, a click here bubbles, in React's synthetic tree,
      // through PopoverTrigger up into whatever rendered it — including
      // components/ui/modal.tsx's own backdrop `onClick`, which closes the
      // modal because the click's real DOM target isn't inside its
      // `panelRef`. Stop it here so opening a date/time popover from inside
      // a Modal never closes the modal out from under the user.
      onClick={(e) => {
        e.stopPropagation();
        onClick?.(e);
      }}
      {...props}
    />
  </PopoverPrimitive.Portal>
));
PopoverContent.displayName = PopoverPrimitive.Content.displayName;

export { Popover, PopoverTrigger, PopoverAnchor, PopoverClose, PopoverContent };
