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
npm ci                   # Install dependencies
cp env.example .env      # Configure environment (edit .env; it is not in the repository)
npm run db:push          # Sync schema with your LOCAL database only (never HML/PROD)
npm run dev              # Run dev server → http://localhost:3001
```

> **Swagger UI**: http://localhost:3001/docs

---

## Requirements

| Requirement | Version |
|-------------|---------|
| Node.js | >=22.12.0 <23 (required for OAuth v2) |
| PostgreSQL | 14+ with pgvector |

---

## Tech Stack

| Layer | Technology |
|-------|------------|
| Framework | NestJS 10 |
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

---

## Scripts

| Command | Description |
|---------|-------------|
| `npm run dev` | Dev mode (watch) |
| `npm run build` | Production build |
| `npm start` | Run build |
| `npm run db:push` | Sync schema with your LOCAL database only (never HML/PROD) |
| `npm run db:generate` | Generate Prisma client |
| `npm run db:migrate` | Apply pending migrations, pre then post (local DBs; CI applies HML/PROD per phase) |
| `npm run db:studio` | Prisma Studio |
| `npm run test -- --maxWorkers=4` | All tests |
| `npm run test:unit -- --maxWorkers=4` | Unit tests |
| `npm run test:cov -- --maxWorkers=4` | Coverage |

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
| GitHub Actions | Build and deploy to Railway (no tests: they run locally) |
| Railway | Runs the API |

The deploy workflows are in `.github/workflows/` of the root (`api-hml.yml`, `api-prod.yml`); migrations:
[db/migrations/README.md](db/migrations/README.md).

---

## Troubleshooting

`Cannot find module '.prisma/client'`: run `npm run db:generate`.

---

## Useful Links

| Resource | URL |
|----------|-----|
| Swagger UI | http://localhost:3001/docs |
| Prisma Studio | `npm run db:studio` |
| Health Check | http://localhost:3001/health |
