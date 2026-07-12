"use client";

import type { CSSProperties, ReactNode } from "react";
import { Typography } from "@/components/ui/typography";

interface EntityListRowProps {
  icon?: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  selected?: boolean;
  onClick?: () => void;
  style?: CSSProperties;
}

interface EntityGridRowProps {
  columns: string;
  isLast?: boolean;
  children: ReactNode;
  onClick?: () => void;
  style?: CSSProperties;
}

export function EntityListRow({
  icon,
  title,
  subtitle,
  actions,
  selected = false,
  onClick,
  style,
}: EntityListRowProps) {
  const content = (
    <>
      {icon ? <div style={{ flexShrink: 0 }}>{icon}</div> : null}
      <div style={{ flex: 1, minWidth: 0 }}>
        {/* display:block is required for text-overflow ellipsis — the Typography
            span sits inside this wrapper div, so it isn't blockified by flex. */}
        <Typography variant="body" weight={500} truncate style={{ display: "block" }}>
          {title}
        </Typography>
        {subtitle ? (
          <Typography
            variant="meta"
            tone="tertiary"
            truncate
            style={{ marginTop: 2, display: "block" }}
          >
            {subtitle}
          </Typography>
        ) : null}
      </div>
      {actions ? <div style={{ display: "flex", gap: 4, flexShrink: 0 }}>{actions}</div> : null}
    </>
  );

  const rowStyle: CSSProperties = {
    cursor: onClick ? "pointer" : undefined,
    display: "flex",
    alignItems: "center",
    gap: 12,
    padding: "12px 16px",
    borderRadius: "var(--radius-md)",
    border: `1px solid ${selected ? "var(--accent-purple)" : "var(--border-subtle)"}`,
    background: selected ? "var(--bg-tertiary)" : "var(--bg-secondary)",
    transition: "border-color 0.15s, background 0.15s",
    ...style,
  };

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        style={{
          appearance: "none",
          width: "100%",
          color: "inherit",
          font: "inherit",
          textAlign: "left",
          ...rowStyle,
        }}
      >
        {content}
      </button>
    );
  }

  return <div style={rowStyle}>{content}</div>;
}

export function EntityGridRow({
  columns,
  isLast = false,
  children,
  onClick,
  style,
}: EntityGridRowProps) {
  const rowStyle: CSSProperties = {
    display: "grid",
    gridTemplateColumns: columns,
    gap: 0,
    width: "100%",
    padding: "12px 20px",
    alignItems: "center",
    border: 0,
    borderBottom: isLast ? "none" : "1px solid var(--border-subtle)",
    background: onClick ? undefined : "transparent",
    color: "inherit",
    font: "inherit",
    textAlign: "left",
    cursor: onClick ? "pointer" : undefined,
    ...style,
  };

  if (onClick) {
    return (
      <button
        type="button"
        data-entity-grid-row="true"
        data-clickable="true"
        onClick={onClick}
        className="group transition-[background-color,box-shadow] duration-150 hover:bg-[var(--bg-tertiary)] hover:shadow-[inset_3px_0_0_var(--accent-purple)] focus-visible:bg-[var(--bg-tertiary)] focus-visible:shadow-[inset_3px_0_0_var(--accent-purple)] focus-visible:outline-none"
        style={rowStyle}
      >
        {children}
      </button>
    );
  }

  return (
    <div data-entity-grid-row="true" style={rowStyle}>
      {children}
    </div>
  );
}
