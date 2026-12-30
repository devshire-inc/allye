import type { ReactNode } from "react";
import { Link } from "react-router-dom";

// Shared pieces of the Team lane cards (`lcard`, `ktop`, `ttl`, `small`, `tag`, `key` in d2.py / dkit.py).
// Area-local (D-16): Home is the only user.

export type CardTone = "default" | "warn" | "red" | "cyan";

const BORDER: Record<CardTone, string> = {
  default: "border-ay-b",
  warn: "border-ay-warn",
  red: "border-ay-red",
  cyan: "border-ay-cyan",
};

interface LaneCardProps {
  /** A link card; omit it for a card whose content holds its own controls (no nested interactive elements). */
  to?: string;
  tone?: CardTone;
  dashed?: boolean;
  /** "Needs you" halo (artifact `box-shadow: 0 0 0 3px glow`). */
  glow?: boolean;
  label?: string;
  children: ReactNode;
}

export function LaneCard({ to, tone = "default", dashed = false, glow = false, label, children }: LaneCardProps) {
  const className = [
    "flex min-w-0 flex-col gap-ay-6 rounded-ay-12 border bg-ay-p px-ay-12 py-ay-10 text-left no-underline",
    dashed ? "border-dashed border-ay-b2" : BORDER[tone],
    glow ? "ring-2 ring-ay-glow" : "",
    to ? "transition-colors duration-ay-dim ease-ay hover:bg-ay-r motion-reduce:transition-none" : "",
  ].join(" ");
  return to ? (
    <Link to={to} aria-label={label} data-card className={className}>
      {children}
    </Link>
  ) : (
    <div data-card className={className}>
      {children}
    </div>
  );
}

export function CardKey({ children }: { children: ReactNode }) {
  return <span className="shrink-0 whitespace-nowrap font-mono text-ay-xs text-ay-m">{children}</span>;
}

export function CardTag({ children }: { children: string }) {
  return (
    <span className="inline-flex h-ay-20 shrink-0 items-center whitespace-nowrap rounded-ay-4 bg-ay-r px-ay-6 font-mono text-ay-2xs font-bold tracking-wide text-ay-m">
      {children}
    </span>
  );
}

/** Top row: key, optional tag, spacer, optional right slot. */
export function CardTop({ cardKey, tag, right }: { cardKey: ReactNode; tag?: string; right?: ReactNode }) {
  return (
    <span className="flex min-w-0 items-center gap-ay-6">
      <CardKey>{cardKey}</CardKey>
      {tag ? <CardTag>{tag}</CardTag> : null}
      <span className="flex-1" />
      {right}
    </span>
  );
}

export function CardTitle({ children, muted = false }: { children: ReactNode; muted?: boolean }) {
  return <span className={`line-clamp-3 text-ay-sm leading-snug ${muted ? "text-ay-m" : "text-ay-t"}`}>{children}</span>;
}

export function CardSmall({ children, tone = "muted" }: { children: ReactNode; tone?: "muted" | "warn" | "red" }) {
  const color = tone === "warn" ? "text-ay-warn" : tone === "red" ? "text-ay-red" : "text-ay-m";
  return <span className={`text-ay-xs leading-snug ${color}`}>{children}</span>;
}
