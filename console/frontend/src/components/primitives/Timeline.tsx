import type { ComponentProps } from "react";
import "./timeline.css";

export type TimelineTone = "muted" | "ok" | "bad" | "warn" | "live";

const markerSymbols: Partial<Record<TimelineTone, string>> = {
  ok: "✓",
  bad: "×",
  warn: "!",
};

export function Timeline({ className = "", ...props }: ComponentProps<"ol">) {
  return <ol role="list" className={`timeline ${className}`} {...props} />;
}

export function TimelineItem({ className = "", tone = "muted", children, ...props }:
ComponentProps<"li"> & { tone?: TimelineTone }) {
  return <li className={`timeline__item ${className}`} {...props}>
    <TimelineMarker tone={tone} />
    {children}
  </li>;
}

export function TimelineMarker({ tone, compact = false }: { tone: TimelineTone; compact?: boolean }) {
  return <span className="timeline__marker" data-tone={tone} data-compact={compact || undefined}
    aria-hidden="true">{!compact && markerSymbols[tone]}</span>;
}

export function TimelineChip({ tone = "muted", className = "", ...props }:
ComponentProps<"span"> & { tone?: TimelineTone }) {
  return <span className={`timeline__chip ${className}`} data-tone={tone} {...props} />;
}
