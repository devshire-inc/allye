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
| [`apps/mcp-py`](apps/mcp-py/README.md) | The MCP server that connects coding agents to Allye. |
| `.github/workflows` | The deploys and the desktop build. |

## Requirements

- **bun 1.3.8** for the web and desktop apps, and **Node 26 or later** for the web tests.
- **Node 22** and npm for `apps/api`, **Python 3.10 or later** for `apps/mcp-py`.
- PostgreSQL with pgvector for the API.

## Run the web app

```bash
bun install            # from the root
bun run dev:web        # http://localhost:3000/hq/
bun run dev:desktop    # the desktop app with the web dev server
```

The dev server sends `/api` to `http://localhost:3001`, where the API runs ([apps/api](apps/api/README.md)). To use another API,
copy `apps/web/.env.example` to `apps/web/.env` and set `VITE_API_URL`. That file explains every setting.

## Test and build

```bash
bun run check:push     # from the root: lint, types, affected tests and build of what your branch changes
```

GitHub Actions runs no tests, it only deploys. More: [TESTING.md](TESTING.md) and [AGENTS.md](AGENTS.md) (conventions).

## Contribute

Pull requests go to `develop`. Report a security weakness in private: [SECURITY.md](SECURITY.md).

## License

[Elastic License 2.0](LICENSE). Material from other projects: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
