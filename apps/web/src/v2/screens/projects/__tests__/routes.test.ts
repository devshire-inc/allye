// @vitest-environment node
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { getV2Screen, isV2Ready, v2RegistryInternals, type V2RoutesModule } from "@v2/switch/registry";
import { ROUTE_IDS, type RouteId } from "@v2/switch/route-ids";
import { screenRouteIdTag } from "@v2/switch/screen-tag";

const PROJECT_IDS: RouteId[] = [
  ROUTE_IDS.projects,
  ROUTE_IDS.project,
  ROUTE_IDS.epic,
  ROUTE_IDS.spec,
  ROUTE_IDS.task,
  ROUTE_IDS.legacyRedirects,
];
const ROUTES_PATH = "../screens/projects/routes.ts";
const SCREENS_DIR = path.resolve(import.meta.dirname, "../../../screens");

/** The real module, loaded the way production discovers it (a fresh registry reading only routes.ts). */
async function freshBoot() {
  const routes = (await import("../routes")) as V2RoutesModule;
  v2RegistryInternals.setAreaModules({ [ROUTES_PATH]: routes });
}

beforeEach(() => v2RegistryInternals.reset());

describe("Projects registration (AC-14, BR-07)", () => {
  it("fresh boot: every Projects route id is v2-ready at once", async () => {
    await freshBoot();
    for (const id of PROJECT_IDS) expect(isV2Ready(id), id).toBe(true);
    expect(isV2Ready(ROUTE_IDS.kb)).toBe(false);
  });

  it("each registration is the lazy screen built for its own route id", async () => {
    await freshBoot();
    for (const id of PROJECT_IDS) {
      const screen = getV2Screen(id);
      expect(screen, id).toBeDefined();
      expect(screenRouteIdTag(screen as NonNullable<typeof screen>), id).toBe(id);
    }
  });

  it("exports only the synchronous v2Registrations", async () => {
    const routes = await import("../routes");
    expect(Object.keys(routes)).toEqual(["v2Registrations"]);
  });

  it("routes.ts is the only registrar and every screen has a default export", () => {
    const registrars: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== "__tests__" && entry.name !== "testing") walk(full);
        } else if (/\.tsx?$/.test(entry.name) && fs.readFileSync(full, "utf8").includes("registerV2Screen(")) {
          registrars.push(path.relative(path.join(SCREENS_DIR, "projects"), full));
        }
      }
    };
    walk(path.join(SCREENS_DIR, "projects"));
    expect(registrars).toEqual(["routes.ts"]);
    const source = fs.readFileSync(path.join(SCREENS_DIR, "projects/routes.ts"), "utf8");
    for (const [, file] of source.matchAll(/import\('\.\/(\w+)'\)/g)) {
      expect(fs.readFileSync(path.join(SCREENS_DIR, `projects/${file}.tsx`), "utf8"), file).toMatch(/export default /);
    }
  });

  it("the registered ids are exactly the Projects ids of ROUTE_IDS", () => {
    const source = fs.readFileSync(path.join(SCREENS_DIR, "projects/routes.ts"), "utf8");
    const ids = [...source.matchAll(/registerV2Screen\(\s*ROUTE_IDS\.(\w+)/g)].map((m) => m[1]);
    expect(ids.sort()).toEqual([...PROJECT_IDS].sort());
    for (const [, a, b] of source.matchAll(/ROUTE_IDS\.(\w+), lazyScreen[\s\S]*?routeId: ROUTE_IDS\.(\w+)/g)) {
      expect(b).toBe(a);
    }
    vi.resetModules();
  });
});
