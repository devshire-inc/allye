import { cva } from "class-variance-authority";

// Card progress row (prototype P-List / PM-List): mono label, track r, fill accent (specs) or green
// (tasks, 75% opacity). The fill width is data, so it is the one inline style of the screen.
const fill = cva("block h-ay-6 rounded-ay-4", {
  variants: { tone: { accent: "bg-ay-a", green: "bg-ay-g opacity-75" } },
  defaultVariants: { tone: "accent" },
});

export interface ProgressBarProps {
  label: string;
  done: number;
  total: number;
  /** Server percent when it has one (cancelled specs excluded); derived from done/total otherwise. */
  percent?: number;
  tone?: "accent" | "green";
  /** Below md the value is only the percentage (PM-List). */
  compact?: boolean;
}

export function ProgressBar({ label, done, total, percent, tone, compact = false }: ProgressBarProps) {
  const value = total > 0 ? Math.min(100, Math.max(0, Math.round(percent ?? (done / total) * 100))) : 0;
  const text = total === 0 ? `No ${label.toLowerCase()} yet` : compact ? `${value}%` : `${done}/${total} · ${value}%`;
  return (
    <div className="flex flex-col gap-ay-6" aria-label={`${label}: ${total === 0 ? "none yet" : `${done} done of ${total}`}`}>
      <span className="flex justify-between font-mono text-ay-xs text-ay-m">
        <span className="uppercase">{label}</span>
        <span className="text-ay-t2">{text}</span>
      </span>
      {total > 0 ? (
        <span className="block h-ay-6 overflow-hidden rounded-ay-4 bg-ay-r">
          <span role="progressbar" aria-label={`${label} progress`} aria-valuenow={value} aria-valuemin={0} aria-valuemax={100} className={fill({ tone })} style={{ width: `${value}%` }} />
        </span>
      ) : null}
    </div>
  );
}
