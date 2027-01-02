<p align="center">
  <img src="../web/public/logos/icon-accent.svg" alt="Allye" width="96" />
</p>

<p align="center">
  <strong>Allye Cloud Backend API</strong><br/>
  NestJS + Prisma + Supabase + Multi-tenancy
</p>

<p align="center">
  <a href="#quick-start">Quick Start</a> •
  <a href="#project-structure">Structure</a> •
  <a href="#scripts">Scripts</a> •
  <a href="./TESTING.md">Testing</a> •
  <a href="#troubleshooting">Troubleshooting</a>
</p>

---

## Quick Start

```bash
bun install              # Install dependencies (the whole repository, from any folder of it)
cp env.example .env      # Configure environment (edit .env; it is not in the repository)
bun run db:push          # Sync schema with your LOCAL database only (never HML/PROD)
bun run dev              # Run dev server → http://localhost:3001
```

> **Swagger UI**: http://localhost:3001/docs

---

## Requirements

| Requirement | Version |
|-------------|---------|
| Node.js | the version of [`.node-version`](../../.node-version) |
| Bun | the version of `packageManager` in [`package.json`](../../package.json); it installs and starts scripts, Node runs them |
| PostgreSQL | 14+ with pgvector |

---

## Tech Stack

| Layer | Technology |
|-------|------------|
| Framework | NestJS 11 on Express 5 |
| ORM | Prisma 6 |
| Database | PostgreSQL + pgvector |
| Auth | Supabase Auth + JWT |
| Validation | class-validator |
| Docs | Swagger/OpenAPI |
| Logging | Pino |
| i18n | nestjs-i18n (en, es, pt) |

---

## Configuration

Environment variables (database, Supabase, server, OAuth v2): the complete list, with an
explanation of each, is in [`env.example`](./env.example).

Running your own server? Set `ALLYE_DEPLOYMENT=self_hosted`: new organizations get the plan Self-hosted, and only the limits for
teams and people apply. The byte caps for knowledge base files are optional and off when not set.

Passkeys are off until `PASSKEY_RP_ID` holds the exact host of `FRONTEND_URL`, without `https://`, a port or a path; this also holds
for your own server. `FRONTEND_URL` must be https (http only for `localhost` outside production), and
`AUTH_LEGACY_SUPABASE_TOKENS_ENABLED` must be off, or the API does not start. The deployed environments and the way back:
[deploy runbook](../../docs/runbooks/deploy.md#passkeys).

---

## Scripts

| Command | Description |
|---------|-------------|
| `bun run dev` | Dev mode (watch) |
| `bun run build` | Production build |
| `bun run start` | Run build |
| `bun run db:push` | Sync schema with your LOCAL database only (never HML/PROD) |
| `bun run db:generate` | Generate Prisma client |
| `bun run db:migrate` | Apply pending migrations, pre then post (local DBs; CI applies HML/PROD per phase) |
| `bun run db:studio` | Prisma Studio |
| `bun run test` | All tests |
| `bun run test:unit` | Unit tests |
| `bun run test:cov` | Coverage |
| `bun run lint`, `bun run typecheck` | ESLint (only new findings fail), TypeScript |

---

## Project Structure

```
apps/api/
├── prisma/                     # Prisma schema and seed
├── db/migrations/              # SQL migrations (db/migrations/README.md)
├── src/
│   ├── main.ts                 # Entry point
│   ├── app.module.ts           # Root module
│   ├── access/                 # Auth & Permissions
│   ├── modules/                # Business domains
│   ├── common/                 # Shared code
│   ├── config/                 # Configuration
│   ├── database/               # Prisma connection
│   ├── i18n/                   # Translations
│   └── test/                   # Tests
└── scripts/                    # Migrations, database and deploy helpers
```

The module pattern and the conventions: [AGENTS.md](AGENTS.md).

---

## CI/CD

| Platform | Usage |
|----------|-------|
| GitHub Actions | Checks every pull request (`check.yml`), deploys to Railway |
| Railway | Builds [`Dockerfile`](Dockerfile) from the root of the repository and runs the image |

The deploy workflows are in `.github/workflows/` of the root (`api-hml.yml`, `api-prod.yml`); how a deploy works and the way
back: [docs/runbooks/deploy.md](../../docs/runbooks/deploy.md). Migrations: [db/migrations/README.md](db/migrations/README.md);
where that page still says `npm run <name> --`, use `bun run <name>`, and `bunx` for `npx`.

The image on your own computer, from the root of the repository: `docker build -f apps/api/Dockerfile -t allye-api .`

---

## Troubleshooting

`Cannot find module '.prisma/client'`: run `bun run db:generate`.

---

## Useful Links

| Resource | URL |
|----------|-----|
| Swagger UI | http://localhost:3001/docs |
| Prisma Studio | `bun run db:studio` |
| Health Check | http://localhost:3001/health |
