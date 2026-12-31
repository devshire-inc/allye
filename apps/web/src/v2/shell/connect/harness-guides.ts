import { HARNESS_IDS, HARNESS_NAMES, type HarnessId } from "./match-harness";

// The one source of every command, prompt and URL the connect guide shows (ALY-254 BR-03). It follows the UX
// tables of ALY-254 (manual steps) and ALY-335 (guided setup cards) byte for byte; no plugin version is written
// here (the sentences name the latest release, Pi and OMP resolve it with a command) and the app makes no GitHub
// call at runtime.
export type StepGroup = "install" | "auth" | "pair";

export interface GuideStep {
  title: string;
  description: string | null;
  code: string;
  group: StepGroup;
}

export interface FastPath {
  title: string;
  description: string;
  prompt: string;
  /** Description of the "// OR STEP BY STEP" disclosure that holds the manual steps; null when there are none. */
  disclosure: string | null;
}

export interface HarnessGuide {
  id: HarnessId;
  name: string;
  sub: string;
  docsPath: string;
  /** The guided setup card that leads every guide (ALY-335 BR-02). */
  fastPath: FastPath;
  steps: GuideStep[];
}

export const MCP_SERVER_URL = "https://mcp.allye.app/mcp";
export const MCP_SERVER_LABEL = "mcp.allye.app/mcp";
export const SMOKE_PROMPT = "Initialize Allye";
export const SMOKE_EXPECTATION = "The response should show your user, your tenant and your teams.";

const TENANT_PLACEHOLDER = "<tenant>";
const RELEASE_URL = "https://api.github.com/repos/devshire-inc/allye-plugin/releases/latest";
const RESOLVE_VERSION = `VERSION=$(curl -fsSL ${RELEASE_URL} | jq -r '.tag_name // empty'); VERSION="\${VERSION#v}"`;

const lines = (...parts: string[]) => parts.join("\n");

const guidedSetup = (description: string, scope: string, doc: string, disclosure: string | null): FastPath => ({
  title: "Guided setup: paste one sentence",
  description,
  prompt: `Set up Allye for my projects${scope}: read docs/${doc} of the latest release of devshire-inc/allye-plugin on GitHub (the release, never a branch) and go through it with me step by step.`,
  disclosure,
});
const toolSetup = (tool: string, installs: string, disclosure: string) =>
  guidedSetup(
    `Paste into ${tool}. It installs ${installs}, connects Allye and links your project folders. It asks before it changes anything and you sign in once.`,
    ` in ${tool}`,
    "setup-tools.md",
    disclosure,
  );

const GUIDES: Readonly<Record<HarnessId, Omit<HarnessGuide, "id" | "name">>> = {
  "claude-code": {
    sub: "plugin · MCP · hooks",
    docsPath: "/docs/mcp/allye-plugin",
    fastPath: toolSetup(
      "Claude Code",
      "the plugin",
      "Manual path: plugin, MCP server and sign-in, without linking project folders. Pairing hooks is only here.",
    ),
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
        code: lines("/plugin install allye", "/reload-plugins"),
        group: "install",
      },
      {
        title: "Connect the MCP server (OAuth)",
        description: `Run /plugin, pick the Allye MCP server and choose Connect. Your browser opens: sign in, pick ${TENANT_PLACEHOLDER}, approve.`,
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
    sub: "MCP · Bridge via prompt",
    docsPath: "/docs/install/codex",
    fastPath: toolSetup(
      "Codex",
      "the Bridge skill and the Allye section in AGENTS.md",
      "Manual path: MCP server and sign-in only. Guided setup also installs the Bridge skill and the Allye section in AGENTS.md, and links your project folders.",
    ),
    steps: [
      {
        title: "Add the MCP server",
        description: "Manual path, in your terminal:",
        code: lines(`codex mcp add allye --url ${MCP_SERVER_URL}`, "codex mcp get allye"),
        group: "install",
      },
      {
        title: "Sign in with OAuth",
        description: `Your browser opens: sign in, pick ${TENANT_PLACEHOLDER}, approve.`,
        code: "codex mcp login allye",
        group: "auth",
      },
    ],
  },
  opencode: {
    sub: "plugin · MCP",
    docsPath: "/docs/install/opencode",
    fastPath: toolSetup(
      "OpenCode",
      "the Allye plugin",
      "Manual path: MCP server and sign-in only. Guided setup also installs the Allye plugin and links your project folders.",
    ),
    steps: [
      {
        title: "Add Allye to opencode.json",
        description: "Merge this key; keep your other MCP servers.",
        code: `"mcp": { "allye": { "type": "remote", "url": "${MCP_SERVER_URL}", "enabled": true } }`,
        group: "install",
      },
      {
        title: "Sign in with OAuth",
        description: "Then check that allye is listed.",
        code: lines("opencode mcp auth allye", "opencode mcp list"),
        group: "auth",
      },
    ],
  },
  pi: {
    sub: "package · MCP",
    docsPath: "/docs/install/pi",
    fastPath: toolSetup("Pi", "the Allye package", "Manual path: package, MCP server and sign-in, without linking project folders."),
    steps: [
      {
        title: "Install the package",
        description: "Pinned to the latest release.",
        code: lines(RESOLVE_VERSION, 'pi install npm:@allye/pi@"$VERSION"'),
        group: "install",
      },
      {
        title: "Add the MCP server",
        description: null,
        code: `pi mcp add allye --url ${MCP_SERVER_URL}`,
        group: "install",
      },
      {
        title: "Sign in with OAuth",
        description: null,
        code: lines("pi mcp login allye", "pi mcp list"),
        group: "auth",
      },
    ],
  },
  omp: {
    sub: "Oh My Pi · plugin · MCP",
    docsPath: "/docs/install/omp",
    fastPath: toolSetup("OMP", "the Allye plugin", "Manual path: plugin, MCP server and sign-in, without linking project folders."),
    steps: [
      {
        title: "Install the plugin",
        description: "Pinned to the latest release.",
        code: lines(RESOLVE_VERSION, 'omp plugin install @allye/pi@"$VERSION"'),
        group: "install",
      },
      {
        title: "Add the MCP server (inside OMP)",
        description: "OAuth opens in your browser on first use.",
        code: `/mcp add allye --scope user --url ${MCP_SERVER_URL} --transport http`,
        group: "auth",
      },
    ],
  },
  openbot: {
    sub: "bot app · guided setup",
    docsPath: "/docs/install/openbot",
    fastPath: guidedSetup(
      "Paste into any OpenBot chat. Your bot sets up one Commander bot per project. It asks before it creates anything and you sign in once. All bots on your OpenBot server get access to Allye.",
      "",
      "install-openbot.md",
      null,
    ),
    steps: [],
  },
};

export const HARNESS_GUIDES_ORDER: readonly HarnessId[] = HARNESS_IDS;

// split/join, not replace: a tenant name with "$&" or "$1" is inserted literally.
const withTenant = (text: string, tenantName: string) => text.split(TENANT_PLACEHOLDER).join(tenantName);

/** The guide of a harness with the tenant name filled in (plain text; the caller renders it escaped). */
export function harnessGuide(id: HarnessId, tenantName: string): HarnessGuide {
  const guide = GUIDES[id];
  return {
    id,
    name: HARNESS_NAMES[id],
    sub: guide.sub,
    docsPath: guide.docsPath,
    fastPath: { ...guide.fastPath },
    steps: guide.steps.map((step) => ({
      ...step,
      description: step.description === null ? null : withTenant(step.description, tenantName),
    })),
  };
}
