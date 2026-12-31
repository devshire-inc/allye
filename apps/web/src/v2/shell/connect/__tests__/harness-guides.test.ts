// @vitest-environment node
import { describe, expect, it } from "vitest";

import {
  HARNESS_GUIDES_ORDER,
  MCP_SERVER_LABEL,
  SMOKE_EXPECTATION,
  SMOKE_PROMPT,
  harnessGuide,
  type HarnessGuide,
} from "../harness-guides";
import { HARNESS_IDS, HARNESS_NAMES } from "../match-harness";

const TENANT = "Acme Dev";
const MCP_URL = "https://mcp.allye.app/mcp";
const VERSION_LINE =
  "VERSION=$(curl -fsSL https://api.github.com/repos/devshire-inc/allye-plugin/releases/latest | jq -r '.tag_name // empty'); VERSION=\"${VERSION#v}\"";

// The UX harness tables (ALY-254 steps, ALY-335 guided setup cards), written out literally: one assertion per cell.
const EXPECTED = {
  "claude-code": {
    name: "Claude Code",
    sub: "plugin · MCP · hooks",
    docsPath: "/docs/mcp/allye-plugin",
    fastPath: {
      title: "Guided setup: paste one sentence",
      description:
        "Paste into Claude Code. It installs the plugin, connects Allye and links your project folders. It asks before it changes anything and you sign in once.",
      prompt:
        "Set up Allye for my projects in Claude Code: read docs/setup-tools.md of the latest release of devshire-inc/allye-plugin on GitHub (the release, never a branch) and go through it with me step by step.",
      disclosure: "Manual path: plugin, MCP server and sign-in, without linking project folders. Pairing hooks is only here.",
    },
    steps: [
      {
        title: "Add the Allye marketplace",
        description: "In Claude Code, run:",
        code: "/plugin marketplace add devshire-inc/allye-plugin",
        group: "install",
      },
      {
        title: "Install the plugin and reload",
        description: "Loads the Bridge skill and the Allye MCP server.",
        code: "/plugin install allye\n/reload-plugins",
        group: "install",
      },
      {
        title: "Connect the MCP server (OAuth)",
        description: `Run /plugin, pick the Allye MCP server and choose Connect. Your browser opens: sign in, pick ${TENANT}, approve.`,
        code: "/plugin",
        group: "auth",
      },
      {
        title: "Pair hooks · optional",
        description: "Starts every session with your pinned preferences and turns on Live.",
        code: "/allye:hooks pair",
        group: "pair",
      },
    ],
  },
  codex: {
    name: "Codex",
    sub: "MCP · Bridge via prompt",
    docsPath: "/docs/install/codex",
    fastPath: {
      title: "Guided setup: paste one sentence",
      description:
        "Paste into Codex. It installs the Bridge skill and the Allye section in AGENTS.md, connects Allye and links your project folders. It asks before it changes anything and you sign in once.",
      prompt:
        "Set up Allye for my projects in Codex: read docs/setup-tools.md of the latest release of devshire-inc/allye-plugin on GitHub (the release, never a branch) and go through it with me step by step.",
      disclosure: "Manual path: MCP server and sign-in only. Guided setup also installs the Bridge skill and the Allye section in AGENTS.md, and links your project folders.",
    },
    steps: [
      {
        title: "Add the MCP server",
        description: "Manual path, in your terminal:",
        code: `codex mcp add allye --url ${MCP_URL}\ncodex mcp get allye`,
        group: "install",
      },
      {
        title: "Sign in with OAuth",
        description: `Your browser opens: sign in, pick ${TENANT}, approve.`,
        code: "codex mcp login allye",
        group: "auth",
      },
    ],
  },
  opencode: {
    name: "OpenCode",
    sub: "plugin · MCP",
    docsPath: "/docs/install/opencode",
    fastPath: {
      title: "Guided setup: paste one sentence",
      description:
        "Paste into OpenCode. It installs the Allye plugin, connects Allye and links your project folders. It asks before it changes anything and you sign in once.",
      prompt:
        "Set up Allye for my projects in OpenCode: read docs/setup-tools.md of the latest release of devshire-inc/allye-plugin on GitHub (the release, never a branch) and go through it with me step by step.",
      disclosure: "Manual path: MCP server and sign-in only. Guided setup also installs the Allye plugin and links your project folders.",
    },
    steps: [
      {
        title: "Add Allye to opencode.json",
        description: "Merge this key; keep your other MCP servers.",
        code: `"mcp": { "allye": { "type": "remote", "url": "${MCP_URL}", "enabled": true } }`,
        group: "install",
      },
      {
        title: "Sign in with OAuth",
        description: "Then check that allye is listed.",
        code: "opencode mcp auth allye\nopencode mcp list",
        group: "auth",
      },
    ],
  },
  pi: {
    name: "Pi",
    sub: "package · MCP",
    docsPath: "/docs/install/pi",
    fastPath: {
      title: "Guided setup: paste one sentence",
      description:
        "Paste into Pi. It installs the Allye package, connects Allye and links your project folders. It asks before it changes anything and you sign in once.",
      prompt:
        "Set up Allye for my projects in Pi: read docs/setup-tools.md of the latest release of devshire-inc/allye-plugin on GitHub (the release, never a branch) and go through it with me step by step.",
      disclosure: "Manual path: package, MCP server and sign-in, without linking project folders.",
    },
    steps: [
      {
        title: "Install the package",
        description: "Pinned to the latest release.",
        code: `${VERSION_LINE}\npi install npm:@allye/pi@"$VERSION"`,
        group: "install",
      },
      {
        title: "Add the MCP server",
        description: null,
        code: `pi mcp add allye --url ${MCP_URL}`,
        group: "install",
      },
      {
        title: "Sign in with OAuth",
        description: null,
        code: "pi mcp login allye\npi mcp list",
        group: "auth",
      },
    ],
  },
  omp: {
    name: "OMP",
    sub: "Oh My Pi · plugin · MCP",
    docsPath: "/docs/install/omp",
    fastPath: {
      title: "Guided setup: paste one sentence",
      description:
        "Paste into OMP. It installs the Allye plugin, connects Allye and links your project folders. It asks before it changes anything and you sign in once.",
      prompt:
        "Set up Allye for my projects in OMP: read docs/setup-tools.md of the latest release of devshire-inc/allye-plugin on GitHub (the release, never a branch) and go through it with me step by step.",
      disclosure: "Manual path: plugin, MCP server and sign-in, without linking project folders.",
    },
    steps: [
      {
        title: "Install the plugin",
        description: "Pinned to the latest release.",
        code: `${VERSION_LINE}\nomp plugin install @allye/pi@"$VERSION"`,
        group: "install",
      },
      {
        title: "Add the MCP server (inside OMP)",
        description: "OAuth opens in your browser on first use.",
        code: `/mcp add allye --scope user --url ${MCP_URL} --transport http`,
        group: "auth",
      },
    ],
  },
  openbot: {
    name: "OpenBot",
    sub: "bot app · guided setup",
    docsPath: "/docs/install/openbot",
    fastPath: {
      title: "Guided setup: paste one sentence",
      description:
        "Paste into any OpenBot chat. Your bot sets up one Commander bot per project. It asks before it creates anything and you sign in once. All bots on your OpenBot server get access to Allye.",
      prompt:
        "Set up Allye for my projects: read docs/install-openbot.md of the latest release of devshire-inc/allye-plugin on GitHub (the release, never a branch) and go through it with me step by step.",
      disclosure: null,
    },
    steps: [],
  },
} as const;

describe("harness guides (BR-03, AC-10..AC-14)", () => {
  it("covers exactly the six choices in order", () => {
    expect([...HARNESS_GUIDES_ORDER]).toEqual([...HARNESS_IDS]);
    expect(Object.keys(EXPECTED)).toEqual([...HARNESS_IDS]);
  });

  it.each(HARNESS_IDS)("%s matches the UX table byte for byte", (id) => {
    const want = EXPECTED[id];
    const guide = harnessGuide(id, TENANT);
    expect(guide.id).toBe(id);
    expect(guide.name).toBe(want.name);
    expect(guide.name).toBe(HARNESS_NAMES[id]);
    expect(guide.sub).toBe(want.sub);
    expect(guide.docsPath).toBe(want.docsPath);
    expect(guide.fastPath).toEqual(want.fastPath);
    expect(guide.steps).toEqual(want.steps);
  });

  it("fills the tenant in every <tenant> placeholder and leaves none behind", () => {
    for (const id of HARNESS_IDS) {
      expect(JSON.stringify(harnessGuide(id, TENANT))).not.toContain("<tenant>");
    }
  });

  it("inserts the tenant name literally (no replacement patterns)", () => {
    const guide = harnessGuide("codex", "Acme $& $1 <b>");
    expect(guide.steps[1].description).toBe("Your browser opens: sign in, pick Acme $& $1 <b>, approve.");
  });

  it("does not mutate the shared data between calls", () => {
    harnessGuide("claude-code", "First");
    expect(harnessGuide("claude-code", "Second").steps[2].description).toContain("pick Second, approve");
  });

  it("only OpenBot has no manual steps and no disclosure (ALY-335 BR-03)", () => {
    for (const id of HARNESS_IDS) {
      const guide = harnessGuide(id, TENANT);
      expect(guide.steps.length === 0).toBe(id === "openbot");
      expect(guide.fastPath.disclosure === null).toBe(id === "openbot");
    }
  });

  it("points at no plugin branch and claims no test or duration (ALY-335 BR-02, BR-06, AC-13)", () => {
    for (const id of HARNESS_IDS) {
      const text = JSON.stringify(harnessGuide(id, TENANT));
      expect(text).not.toMatch(/allye-plugin\/(main|develop|blob|tree)|raw\.githubusercontent/);
      expect(text).not.toMatch(/tested|verified|observed|minute/i);
    }
  });

  it("ships no TODO, no literal version and the one MCP URL", () => {
    for (const id of HARNESS_IDS) {
      const text = JSON.stringify(harnessGuide(id, TENANT));
      expect(text).not.toMatch(/todo/i);
      expect(text).not.toMatch(/needs api/i);
      expect(text).not.toMatch(/\d+\.\d+\.\d+/);
      expect(text).not.toMatch(/allye-(pi|opencode)/); // the old package names
    }
    expect(MCP_SERVER_LABEL).toBe("mcp.allye.app/mcp");
    expect(MCP_URL).toBe(`https://${MCP_SERVER_LABEL}`);
    const manual = (guide: HarnessGuide) => guide.steps.map((step) => step.code).join("\n");
    for (const id of ["codex", "opencode", "pi", "omp"] as const) {
      expect(manual(harnessGuide(id, TENANT))).toContain(MCP_URL);
    }
  });

  it("ends every guide with the smoke prompt and its expectation (AC-14)", () => {
    expect(SMOKE_PROMPT).toBe("Initialize Allye");
    expect(SMOKE_EXPECTATION).toBe("The response should show your user, your tenant and your teams.");
  });
});
