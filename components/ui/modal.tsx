"use client";

import { type ReactNode, useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { logElementVisuals, logVisualBoolean, logVisualRange } from "@/lib/visual-debug";

interface ModalProps {
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  maxWidth?: number;
}

export function Modal({ open, onClose, children, maxWidth = 400 }: ModalProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const isClient = useSyncExternalStore(
    () => () => {},
    () => true,
    () => false,
  );

  useEffect(() => {
    if (!open) return;
    // Nested Radix layers (Popover/Select, used by the date/time pickers
    // rendered inside this modal) install their own document-level Escape
    // listener via DismissableLayer, registered with { capture: true } and
    // run on the capture phase — which always fires before this listener's
    // bubble phase, even though both targets are `document`. When Radix
    // dismisses a layer on Escape it calls event.preventDefault() first
    // (see @radix-ui/react-dismissable-layer's handleKeyDown). So if a
    // nested popover just closed itself, defaultPrevented is already true
    // by the time we get here — skip closing the modal in that case and let
    // a second Escape close it instead.
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) onClose();
    };
    document.addEventListener("keydown", handleKey);
    return () => document.removeEventListener("keydown", handleKey);
  }, [open, onClose]);

  useEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    if (!panel) return;

    const logLayout = () => {
      // The panel has overflow:hidden and no maxHeight — if content is taller than
      // the viewport it gets clipped with no way to scroll. Flag that.
      const maxAllowedHeight = window.innerHeight;
      logVisualRange("Modal", {
        label: "panel height (clips viewport if exceeded)",
        value: panel.offsetHeight,
        min: 0,
        max: maxAllowedHeight,
      });
      logVisualRange("Modal", {
        label: "panel width",
        value: panel.offsetWidth,
        min: 0,
        max: maxWidth,
      });
      logVisualBoolean(
        "Modal",
        "content clipped (taller than viewport)",
        panel.scrollHeight > panel.clientHeight + 1 || panel.offsetHeight > window.innerHeight,
        false,
        {
          scrollHeight: panel.scrollHeight,
          clientHeight: panel.clientHeight,
          viewport: window.innerHeight,
        },
      );
      logElementVisuals("Modal", "panel", panel, {
        shouldOverflowX: false,
        shouldOverflowY: false,
      });
    };

    logLayout();
    const resizeObserver = new ResizeObserver(logLayout);
    resizeObserver.observe(panel);
    window.addEventListener("resize", logLayout);
    return () => {
      resizeObserver.disconnect();
      window.removeEventListener("resize", logLayout);
    };
  }, [open, maxWidth]);

  const handleBackdropClick = useCallback(
    (e: React.MouseEvent) => {
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) {
        onClose();
      }
    },
    [onClose],
  );

  if (!open || !isClient) return null;

  return createPortal(
    <div
      onClick={handleBackdropClick}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 3000,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "var(--overlay)",
        backdropFilter: "blur(6px)",
        WebkitBackdropFilter: "blur(6px)",
        animation: "modal-overlay-in 200ms ease-out",
      }}
    >
      <style>{`
        @keyframes modal-overlay-in {
          from { opacity: 0; }
          to { opacity: 1; }
        }
        @keyframes modal-panel-in {
          from {
            opacity: 0;
            transform: scale(0.92) translateY(8px);
          }
          to {
            opacity: 1;
            transform: scale(1) translateY(0);
          }
        }
      `}</style>

      <div
        ref={panelRef}
        style={{
          width: "100%",
          maxWidth,
          margin: "var(--space-lg)",
          background: "var(--bg-secondary)",
          border: "1px solid var(--border-default)",
          borderRadius: "var(--radius-lg)",
          boxShadow: "var(--shadow-lg)",
          overflow: "hidden",
          animation: "modal-panel-in 260ms cubic-bezier(0, 0, 0.2, 1)",
        }}
      >
        {children}
      </div>
    </div>,
    document.body,
  );
}
