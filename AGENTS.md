# AGENTS.md

Allye is a project management product (projects, specs, tasks, knowledge base, todos, memories, skills). This repository
holds every part of it:

| Path | What it is | Guide |
| --- | --- | --- |
| `apps/web` | React 19 web app (Vite, TypeScript, Tailwind), served under `/hq/` | this file |
| `apps/desktop` | Electron shell around the web app | this file |
| `apps/mobile` | Placeholder, not configured | |
| `apps/api` | NestJS API with Prisma and PostgreSQL | [apps/api/AGENTS.md](apps/api/AGENTS.md) |
| `apps/mcp` | MCP server in TypeScript (staging); tools in `src/tools` | [apps/mcp/README.md](apps/mcp/README.md) |
| `apps/mcp-py` | MCP server in Python (production, until a later change) | [apps/mcp-py/README.md](apps/mcp-py/README.md) |

The TypeScript apps are one **Bun** workspace with one lockfile, `bun.lock`; `apps/mcp-py` uses Python and is installed from its
own folder. How to test: [TESTING.md](TESTING.md).

- **Bun installs and starts scripts, Node runs the programs** and the tests: never `bun <file>`, `--bun`, npm or npx (`bunx` for
  a tool of the lockfile). Why: [docs/adr/node-26-and-bun.md](docs/adr/node-26-and-bun.md).
- **The Node version is only in `.node-version`, the Bun version only in `packageManager` of the root `package.json`.** Only
  the Dockerfiles of the API and of the MCP server repeat them, and `node scripts/check-tools.mjs --repository` compares.
- **Shared versions** (TypeScript, Zod, Node types, ESLint) are in the `catalog` of the root `package.json`; an app writes `catalog:`
  (`apps/mcp` has its own `zod`: [why](docs/adr/mcp-typescript-sdk.md)).
  Version overrides are there too, each under the package that needs it.
- **Install scripts** run only for `trustedDependencies`. A new name there needs a reason and a change of `scripts/check-tools.test.mjs`.

## Commands

```bash
# From the root:
bun install              # install every TypeScript app
bun run lint             # also typecheck, test and build: every app, or one app from its folder
bun run dev:web          # web dev server, http://localhost:3000/hq/ (/api is proxied to :3001)
bun run dev:desktop      # Electron and the web dev server
bun run build:web        # build the web app
bun run --cwd apps/desktop pack   # the packed desktop app of this system, in apps/desktop/dist-electron
bun run check:push       # before a push: lint, types, affected tests, build of what changed
bun run --cwd apps/mcp test      # tests of the MCP server

# From apps/web:
bun run lint             # ESLint, includes the layer rule of src/v2
bun run typecheck
bun run test:related <src files>   # only the tests that import those files
bun run test:changed     # only the tests the branch affects
bun run test             # everything
bun run build && bun run check:bundle   # production build and the size limit of the first load
```

`check.yml` checks every pull request, and `check` must be green. Run `check:push` first: it is faster.

**Lint:** one shared setup in `eslint.config.js` of the root, extended by each app; every rule is an error. The findings of before
are in `eslint-suppressions.json` of each app: never add one. After you correct one, run `bun run lint --prune-suppressions` there.

## Conventions

- `@/` maps to `src/`, `@v2/` to `src/v2/`. Prefer `import type`, named exports, `interface` for objects and `type` for unions.
- Data flow: `types/*.types.ts` → `services/*.service.ts` (one class instance on the shared `api`) → `hooks/use-*.ts` (TanStack
  Query, keys only from `lib/query-keys.ts`) → `src/v2/screens`.
- Zod schemas are in `src/lib/schemas/*.schema.ts`. Register a new service or hook in its barrel file.
- Errors for people go through `toUserError` (`notifyError` for a toast, `ErrorState` in a page), never through ad-hoc text.
- Hooks read the selected team only from `useTeamScope` (`lib/team-scope-store.ts`), and the query key of a team list holds the team.

Do not:

- add `as any` or `@ts-ignore`, or a blanket `eslint-disable`;
- add screens or components outside `src/v2`;
- weaken the Electron security settings (sandbox, CSP, allowed navigation, permission handler, deep link checks, fuses).

## The `src/v2` tree

`screens` → `shell`, `patterns`, `ui`, `assets`, `access` → `tokens`. An arrow is the only allowed direction, and
`eslint-rules/v2-boundary.js` enforces it.

- **`ui`**: one component per concern (`RowMenu`, `useConfirm`, `StatusChip`, `Dialog`, `Sheet`, `EmptyState`, ...). Screens import
  them from the `@v2/ui` barrel and never import Radix, dnd-kit, lucide, sonner or a graph library themselves.
- **`patterns`**: page building blocks (`Document`, `Editor`, `Tree`, `Board`, `Composer`, `FilterBar`, `PropertyPanel`, ...). They
  take data as props and return intents (`onMove`, `onSave`); services, queries and permissions stay in the screen.
- **A component that two areas need** moves to `ui` or `patterns`. An area never imports from another area.
- **`tokens`**: use only the `ay` tokens (`bg-ay-bg`, `p-ay-12`, `text-ay-md`), no raw colours or pixel values. Themes come from
  `tokens/themes.json`; after a change run `bun run gen:themes` in `apps/web` and commit the result.
- **`access`**: every action, menu entry and route is gated through `@v2/access` (`useCan`, `useCanProject`, `<Can>`), never by
  reading `permissions` directly. A new screen area adds a test with the role matrix of `@v2/access/testing`.
- **`switch`**: a screen is registered lazily in `screens/<area>/routes.ts` under an id of `ROUTE_IDS`.
- **Raw HTML** is refused by lint outside `MarkdownViewer` and `MermaidView`.

Rules that are easy to break:

- **Session**: only a 400, 401 or 403 of the refresh endpoint ends a session (`lib/token-refresh.ts`). A timeout or a 5xx keeps it.
- **Live**: text of an agent is shown only through `agentText` or `AgentText`. The server decides `attention`; the app never does.
- **Todos** belong to one person and are never shared.
- **Service worker**: there is one (`src/sw/sw.ts`), it caches only the app shell, and the desktop build has none.
- **Size**: `bundle-budget.json` only goes down.

## Branches

Pull requests go to `develop`, releases go from `develop` to `main`. A push to either branch deploys the parts that changed.
