<p align="center">
  <img src="apps/web/public/logos/icon-accent.svg" alt="Allye" width="96" height="96" />
</p>

# Allye

A project management product for people and coding agents: projects, specs, tasks, knowledge base, todos, memories and skills.

## What is in this repository

| Path | What it is |
| --- | --- |
| `apps/web` | The web app: React 19, Vite, Tailwind, served under `/hq/`. |
| `apps/desktop` | The desktop app: Electron around the web app. |
| `apps/mobile` | Placeholder, not configured yet. |
| [`apps/api`](apps/api/README.md) | The API: NestJS, Prisma, PostgreSQL. |
| [`apps/mcp`](apps/mcp/README.md) | The MCP server that connects coding agents to Allye: TypeScript, over HTTP or stdio. |
| `.github/workflows` | The checks of a pull request, the deploys and the desktop build. |

## Requirements

- **Node** in the version of [`.node-version`](.node-version) and **Bun** in the version of `packageManager` in
  [`package.json`](package.json). With [mise](https://mise.jdx.dev), `mise install` in this folder gets both. Bun installs the
  packages and starts the scripts, Node runs the programs. npm, pnpm and yarn do not work here.
- PostgreSQL with pgvector for the API.

The install brings the rest. TypeScript 7 checks and builds (`tsc`); TypeScript 6 is installed beside it, under the name
`typescript`, for the tools that need the compiler's JavaScript API
([why](docs/adr/typescript-7-and-vite-8.md)). The web app is built with Vite 8 and runs in Chrome and Edge 111, Firefox 114,
Safari 16.4 and newer.

## Commands

One install for the whole repository. The same names work in the root for everything, and in the folder of one app:

```bash
bun install            # every app
bun run lint           # ESLint; only new findings fail
bun run typecheck
bun run test
bun run build
```

## Run the web app

```bash
bun run dev:web        # http://localhost:3000/hq/
bun run dev:desktop    # the desktop app with the web dev server
```

The dev server sends `/api` to `http://localhost:3001`, where the API runs ([apps/api](apps/api/README.md)). To use another API,
copy `apps/web/.env.example` to `apps/web/.env` and set `VITE_API_URL`. That file explains every setting.

## Before a push

```bash
bun run check:push     # from the root: lint, types, affected tests and build of what your branch changes
```

GitHub checks every pull request again. More: [TESTING.md](TESTING.md), [AGENTS.md](AGENTS.md) (conventions) and
[docs/runbooks/deploy.md](docs/runbooks/deploy.md) (deploys).

## Contribute

Start with [CONTRIBUTING.md](CONTRIBUTING.md). Pull requests go to `develop`. Report a security weakness in private: [SECURITY.md](SECURITY.md).

## License

[Elastic License 2.0](LICENSE). Material from other projects: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
