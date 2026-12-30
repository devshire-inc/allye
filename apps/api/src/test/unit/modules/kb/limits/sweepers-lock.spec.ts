import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const KB_ROOT = join(__dirname, "..", "..", "..", "..", "..", "modules", "kb");

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (full.endsWith(".ts")) out.push(full);
  }
  return out;
}

/** Source without comments and string literals' content kept (identifiers are what the scan looks for). */
function code(path: string): string {
  return readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const files = walk(KB_ROOT);
const timers = files.filter((f) => /@(Cron|Interval|Timeout)\(/.test(code(f)));

describe("every sweeper of the kb module takes the shared advisory lock (AC-40, D-16)", () => {
  it("finds the known sweepers (a rename or a removal must update this list on purpose)", () => {
    const names = timers.map((f) => f.slice(KB_ROOT.length + 1)).sort();
    for (const expected of [
      "attachments/orphans.sweeper.ts",
      "limits/version-bytes.metric.ts",
      "trash/purge.sweeper.ts",
      "versions/kb-session-sweeper.ts",
    ]) {
      expect(names).toContain(expected);
    }
  });

  it("no scheduled method is anything but @Cron, and no timer is hand rolled", () => {
    for (const f of files) {
      const text = code(f);
      expect({ f, interval: /@(Interval|Timeout)\(/.test(text) }).toEqual({ f, interval: false });
      expect({ f, setInterval: /\bsetInterval\(/.test(text) }).toEqual({ f, setInterval: false });
    }
  });

  it.each(timers.map((f) => [f.slice(KB_ROOT.length + 1), f]))("%s injects KbSweeperLock and runs every batch through runExclusive", (_name, file) => {
    const text = code(file);
    expect(text).toMatch(/import \{[^}]*KbSweeperLock[^}]*\} from ".*sweeper-lock\.js"/);
    expect(text).toMatch(/private readonly \w+: KbSweeperLock/);
    expect(text).toMatch(/\.runExclusive(<[^>(]*>)?\(/);
    // the tick body never reaches the database through a client of its own
    expect(text).not.toMatch(/\$transaction\(/);
    expect(text).not.toMatch(/pg_try_advisory_lock\(/);
  });

  it("the sweeper classes are provided by the module (a sweeper that is not provided never runs)", () => {
    const module = readFileSync(join(KB_ROOT, "kb.module.ts"), "utf8");
    for (const f of timers) {
      const classes = [...code(f).matchAll(/export class (\w+)/g)].map((m) => m[1]);
      expect(classes.some((c) => new RegExp(`\\b${c}\\b`).test(module.replace(/\/\*[\s\S]*?\*\//g, "")))).toBe(true);
    }
  });

  it("sweepers keep running for archived projects: no policy, project or space filter in their code", () => {
    // the sweepers and the statements they run (their repositories) never consult the archived flag or the policy
    const scanned = new Set<string>(timers);
    for (const extra of ["trash/kb-trash.repository.ts", "attachments/attachments.repository.ts", "versions/kb-versions.repository.ts"]) {
      scanned.add(join(KB_ROOT, extra));
    }
    for (const f of scanned) {
      const text = code(f);
      expect({ f, archived: /archived/i.test(text) && !/projectArchived\s*=\s*false/.test(text) }).toEqual({ f, archived: false });
      expect({ f, policy: /capabilitiesOf|readableSpaceIds|KbPolicy|canWrite\(|canRead\(/.test(text) }).toEqual({ f, policy: false });
    }
  });
});
