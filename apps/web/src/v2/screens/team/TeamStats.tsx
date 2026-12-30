import { PixelIcon, type GlyphName } from "@v2/assets";

const ICON = 16;

export type StatCardId = "users" | "invites" | "teams" | "groups";

export interface TeamStatsValues {
  totalUsers: number;
  activeUsers: number;
  pendingUsers: number;
  totalTeams: number;
  totalAccessGroups: number;
}

interface StatDef {
  id: StatCardId;
  label: string;
  value: number;
  sub: string;
  glyph: GlyphName;
  tone: string;
}

function statDefs(stats: TeamStatsValues): StatDef[] {
  return [
    { id: "users", label: "Total Users", value: stats.totalUsers, sub: `${stats.activeUsers} active`, glyph: "mywork", tone: "text-ay-a" },
    { id: "invites", label: "Pending Invites", value: stats.pendingUsers, sub: "Awaiting acceptance", glyph: "plus", tone: "text-ay-warn" },
    { id: "teams", label: "Teams", value: stats.totalTeams, sub: "Active teams", glyph: "team", tone: "text-ay-blue" },
    { id: "groups", label: "Access Groups", value: stats.totalAccessGroups, sub: "Permission sets", glyph: "settings", tone: "text-ay-vio" },
  ];
}

interface TeamStatsProps {
  stats: TeamStatsValues;
  /** Phone and tablet: compact tiles. */
  compact?: boolean;
  onSelect: (id: StatCardId) => void;
}

/**
 * Four stat cards (T4, T33). Prototype Team: padding 18/20, radius 18 -> 16, mono 11 label and mono 32
 * value; M-Team: four compact centered tiles (mono 20 value, 10.5 -> 11 label).
 */
export function TeamStats({ stats, compact = false, onSelect }: TeamStatsProps) {
  const defs = statDefs(stats);
  if (compact) {
    return (
      <ul className="m-ay-0 grid list-none grid-cols-4 gap-ay-8 p-ay-0" aria-label="Team stats">
        {defs.map((d) => (
          <li key={d.id} className="flex">
            <button
              type="button"
              onClick={() => onSelect(d.id)}
              className="flex flex-1 flex-col items-center gap-ay-2 rounded-ay-12 border border-ay-b bg-ay-p px-ay-6 py-ay-10 text-ay-t transition-transform active:scale-95 motion-reduce:transition-none"
            >
              <span className="font-mono text-ay-2xl font-bold">{d.value}</span>
              <span className="text-ay-xs text-ay-m">{d.label}</span>
            </button>
          </li>
        ))}
      </ul>
    );
  }
  return (
    <ul className="m-ay-0 grid list-none grid-cols-4 gap-ay-14 p-ay-0" aria-label="Team stats">
      {defs.map((d) => (
        <li key={d.id} className="flex">
          <button
            type="button"
            onClick={() => onSelect(d.id)}
            className="flex flex-1 animate-ay-rise flex-col gap-ay-6 rounded-ay-16 border border-ay-b bg-ay-p p-ay-20 text-left text-ay-t transition-transform hover:-translate-y-ay-2 motion-reduce:animate-none motion-reduce:transition-none"
          >
            <span className="flex items-center justify-between font-mono text-ay-xs uppercase text-ay-m">
              <span>{d.label}</span>
              <span className={d.tone}>
                <PixelIcon name={d.glyph} size={ICON} />
              </span>
            </span>
            <span className="font-mono text-ay-4xl font-bold">{d.value}</span>
            <span className="text-ay-sm text-ay-m">{d.sub}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}
