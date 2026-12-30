/**
 * The permission option table (ALY-289 D-02, D-20): seven closed ids, each with one fixed neutral English label, one behavior and
 * one scope. Labels are constants, never built from a payload. The array order is the wire order. Every read, decide and wait path
 * goes through this module; the stored value is a list of ids, so label and scope always come from here, by id.
 */
export type OptionId = "allow_once" | "allow_edits_session" | "allow_session" | "allow_folder" | "allow_always" | "switch_auto" | "deny";
export type OptionScope = "once" | "session" | "folder" | "persistent" | "mode";

export interface OptionDef {
  readonly id: OptionId;
  readonly label: string;
  readonly behavior: "allow" | "deny";
  readonly scope: OptionScope;
}

export const OPTION_TABLE: readonly OptionDef[] = [
  { id: "allow_once", label: "Yes", behavior: "allow", scope: "once" },
  { id: "allow_edits_session", label: "Yes, allow all edits this session", behavior: "allow", scope: "mode" },
  { id: "allow_session", label: "Yes, allow for this session", behavior: "allow", scope: "session" },
  { id: "allow_folder", label: "Yes, allow this folder", behavior: "allow", scope: "folder" },
  { id: "allow_always", label: "Yes, always allow", behavior: "allow", scope: "persistent" },
  { id: "switch_auto", label: "Yes, switch to auto mode", behavior: "allow", scope: "mode" },
  { id: "deny", label: "No", behavior: "deny", scope: "once" },
];

const BY_ID: ReadonlyMap<string, OptionDef> = new Map(OPTION_TABLE.map((o) => [o.id, o]));

export function isOptionId(value: unknown): value is OptionId {
  return typeof value === "string" && BY_ID.has(value);
}

/** True when `{id, label}` is exactly an entry of the table (the id is known and the label is its constant label). */
export function isOfferedPair(pair: { id: unknown; label: unknown }): boolean {
  return typeof pair.id === "string" && typeof pair.label === "string" && BY_ID.get(pair.id)?.label === pair.label;
}

/** The wire form of an id, from the table; null for an id outside it. */
export function optionWire(id: string): { id: OptionId; label: string; scope: OptionScope } | null {
  const def = BY_ID.get(id);
  return def ? { id: def.id, label: def.label, scope: def.scope } : null;
}

export function optionBehavior(id: string): "allow" | "deny" | null {
  return BY_ID.get(id)?.behavior ?? null;
}

/**
 * What a row offers, in table order, by filtering the table. A row with stored options: those ids (an id outside the table is
 * ignored). A legacy row (options null): the implied set (D-05), `allow_once` and `deny` for risk exactly `normal`, `deny` alone
 * for any other risk.
 */
export function offeredOptions(row: { options: unknown; risk: string }): OptionDef[] {
  if (Array.isArray(row.options)) {
    const stored = new Set(row.options.filter((v): v is string => typeof v === "string"));
    return OPTION_TABLE.filter((o) => stored.has(o.id));
  }
  const implied: readonly OptionId[] = row.risk === "normal" ? ["allow_once", "deny"] : ["deny"];
  return OPTION_TABLE.filter((o) => implied.includes(o.id));
}
