// @vitest-environment node
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { contrast } from "../../../tokens/__tests__/contrast-util";

// Connect entry contrast (ALY-254.4, AC-03, D-02, BR-12): the connected nav label, the standard Badge count and the
// setup/waiting tags are readable in the two default themes. The pairs are the ones the entry components paint:
// ConnectNavItem connected label `text-ay-t2` on the nav `bg-ay-p`, Badge count `text-ay-bg` on `bg-ay-a`, the Badge
// against the nav (`bg-ay-a` on `bg-ay-p`) and SetupTag `text-ay-warn` on `bg-ay-ws`.

type Themes = Record<string, { light: boolean; tokens: Record<string, string> }>;
const themes = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../../../tokens/themes.json"), "utf8")) as Themes;

const PAIRS = [
  { name: "connected label (t2 on p)", fg: "t2", bg: "p", min: 4.5 },
  { name: "Badge count text (bg on a)", fg: "bg", bg: "a", min: 4.5 },
  { name: "tag text (warn on ws)", fg: "warn", bg: "ws", min: 4.5 },
  { name: "Badge against the nav (a on p)", fg: "a", bg: "p", min: 3 },
] as const;

describe("Connect entry contrast (AC-03)", () => {
  for (const id of ["allye", "allyelight"] as const) {
    describe(id, () => {
      for (const pair of PAIRS) {
        it(`${pair.name} reaches ${pair.min}:1`, () => {
          const tokens = themes[id].tokens;
          expect(contrast(tokens[pair.fg], tokens[pair.bg])).toBeGreaterThanOrEqual(pair.min);
        });
      }
    });
  }
});
