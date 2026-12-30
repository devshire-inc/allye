// Bracket over a group of lanes (`bracket` in d2.py): line, label, note, line. The lines are 1px at 60% opacity in
// the group tone; label mono 10.5 with .08em spacing, note 10.5 `@m`.

export interface LaneBracketSpec {
  id: string;
  /** "NOT CONCLUDED" / "MOVING". */
  label: string;
  /** Sum of the lane counts (`N` / `N+`); null while a lane of the group did not load. */
  count: string | null;
  note: string;
  tone: "warn" | "blue";
  /** How many lanes the bracket spans, from the left. */
  lanes: number;
}

const TONE = {
  warn: { text: "text-ay-warn", line: "bg-ay-warn" },
  blue: { text: "text-ay-blue", line: "bg-ay-blue" },
} as const;

export function LaneBracket({ bracket }: { bracket: LaneBracketSpec }) {
  const tone = TONE[bracket.tone];
  const line = <span aria-hidden="true" className={`h-px flex-1 opacity-60 ${tone.line}`} />;
  return (
    <div data-bracket={bracket.id} className="flex min-w-0 items-center gap-ay-10">
      {line}
      <span className={`whitespace-nowrap font-mono text-ay-xs tracking-widest ${tone.text}`}>
        {bracket.label} · {bracket.count ?? "–"}
      </span>
      <span className="whitespace-nowrap text-ay-xs text-ay-m">{bracket.note}</span>
      {line}
    </div>
  );
}
