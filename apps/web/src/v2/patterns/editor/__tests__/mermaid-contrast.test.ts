// @vitest-environment node
import { THEME_IDS, THEME_TOKENS, type ThemeTokens } from "@v2/tokens";
import { describe, expect, it } from "vitest";

import { contrast, parseColor } from "../../../tokens/__tests__/contrast-util";

// Mermaid contrast report (ALY-255 NFR-04): the token pairs the diagram styling uses, over the 26 themes.
// A REPORT, not a gate: pairs under 4.5:1 (text) or 3:1 (lines) are deviations listed in the pull request,
// not fixed in this spec (themes.json is out of scope). Every colour is composited over `bg` first, as the
// Mermaid palette does (D-06), so translucent tokens are measured as drawn.

type Pair = { label: string; fg: keyof ThemeTokens; bg: keyof ThemeTokens; min: number };

const PAIRS: readonly Pair[] = [
  { label: "t on p (node label)", fg: "t", bg: "p", min: 4.5 },
  { label: "ai on a (key node label)", fg: "ai", bg: "a", min: 4.5 },
  { label: "warn on ws (decision label)", fg: "warn", bg: "ws", min: 4.5 },
  { label: "m on bg (edge line, edge label)", fg: "m", bg: "bg", min: 3 },
  { label: "t2 on bg (secondary text)", fg: "t2", bg: "bg", min: 4.5 },
];

function opaqueOver(value: string, base: string): string {
  const [r, g, b, alpha] = parseColor(value);
  const [br, bgreen, bb] = parseColor(base);
  const mix = (front: number, back: number) => Math.round(front * alpha + back * (1 - alpha));
  return `#${[mix(r, br), mix(g, bgreen), mix(b, bb)].map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
}

function report() {
  return THEME_IDS.map((id) => {
    const tokens = THEME_TOKENS[id];
    const resolve = (name: keyof ThemeTokens) => (name === "bg" ? tokens.bg : opaqueOver(tokens[name], tokens.bg));
    const row: Record<string, string> = { theme: id };
    const low: string[] = [];
    for (const pair of PAIRS) {
      const ratio = contrast(resolve(pair.fg), resolve(pair.bg));
      row[`${pair.fg}/${pair.bg}`] = ratio.toFixed(2);
      if (ratio < pair.min) low.push(`${pair.fg}/${pair.bg} ${ratio.toFixed(2)} < ${pair.min}`);
    }
    return { row, low };
  });
}

describe("Mermaid contrast report (NFR-04)", () => {
  it("reports the used pairs over the 26 themes and lists the deviations without failing on them", () => {
    const rows = report();
    expect(rows).toHaveLength(26);
    for (const { row } of rows) {
      for (const pair of PAIRS) expect(Number(row[`${pair.fg}/${pair.bg}`])).toBeGreaterThanOrEqual(1);
    }
    console.table(rows.map(({ row }) => row));
    const deviations = rows.flatMap(({ row, low }) => low.map((entry) => `${row.theme}: ${entry}`));
    console.info(`Mermaid contrast deviations (${deviations.length}):\n${deviations.join("\n") || "none"}`);
  });
});
