# AGENTS.md - Allye API

## Project Overview

NestJS 10 backend API with Prisma 6 ORM, PostgreSQL (Supabase), multi-tenancy, RBAC permissions, and AI features (embeddings and user-configured LLM providers). TypeScript strict mode, CommonJS output.

See also: [testing](TESTING.md), [migrations](db/migrations/README.md), and `env.example` for every setting.

## Build & Run Commands

```bash
npm ci                         # Install dependencies
npm run dev                    # Dev server with watch (NestJS) → localhost:3001
npm run build                  # Production build (tsc)
npm start                     # Run production build
```

## Database Commands

```bash
npm run db:generate            # Generate Prisma client (also runs on postinstall)
npm run db:push                # Sync schema with your LOCAL database only (never HML/PROD)
npm run db:seed                # Seed database (ts-node prisma/seed.ts)
npm run db:studio              # Prisma Studio GUI
npm run db:migrate:new <slug>  # Scaffold db/migrations/<YYYYMMDDHHmm>_<slug>/
npm run db:migrate             # Apply pending migrations, pre then post (local DBs only; CI applies HML/PROD per phase)
```

Every `db:migrate:*` command (status, dry-run, apply, check, test) and the runner `scripts/db/migrate.cjs`
(needs `MIGRATION_DATABASE_URL`): [db/migrations/README.md#commands](db/migrations/README.md#commands).

### Database migrations (short rules)

- Schema changes ship as SQL in `db/migrations/<YYYYMMDDHHmm>_<slug>/` (conventions: `db/migrations/README.md`).
  There is no `prisma/migrations/`; Prisma Migrate is not used. `prisma migrate diff` generates SQL and gates drift in PRs.
- Deploy workflows run `pre` files before `railway up` and `NN_*.post.sql` files after the new build is healthy.
- `pre` must be backward compatible (expand/contract): additive DDL only; drops/renames/NOT NULL later.
- Enum rule: `ADD VALUE` and its first use go in different files; rows using new labels go in `post` files.
- Applied files are immutable (checksums enforced); fix forward with a new folder. Migrations go through `develop` first.
- `scripts/migrations/**` (including the finished OAuth v2 migration) is historical and never re-run by this runner or by deploys.

## Test Commands

```bash
npm run test:unit -- --maxWorkers=4                                                  # Unit tests only (src/test/unit/)
npm run test:integration -- --maxWorkers=4                                           # Integration tests only (src/test/integration/)
npm run test:e2e -- --maxWorkers=4                                                   # E2E tests only (src/test/e2e/)
npm run test:cov -- --maxWorkers=4                                                   # Coverage report
npx jest --maxWorkers=4 --testPathPatterns="smart-memory"                            # Single test file
npx jest --maxWorkers=4 --testPathPatterns="smart-memory" -t "creates a new memory"  # Single test case
```

- **CPU limit:** always pass `--maxWorkers=4` to Jest (e.g. `npm test -- --maxWorkers=4 --testPathPatterns=<path>`),
  keep any other parallel tool at 4 jobs, and never run two test suites or builds at the same time.
- Use `--testPathPatterns` (plural); the singular `--testPathPattern` was removed in Jest 30 and fails.
- All commands, test config, spec structure, mocking and test environment: [TESTING.md](TESTING.md).
- Authorization census and matrix (ALY-95): static censuses in `src/test/unit/architecture/`
  (`route-inventory`, `route-disposition`, `mcp-delegation-allowlist`, `validation-bypass`, `raw-sql-predicate`, each
  `*.census.spec.ts`) and the DB-backed matrix in `src/test/integration/modules/authz-matrix/`. A new route fails the
  census until it is in `src/test/fixtures/route-inventory.json` with a disposition. Regenerate the inventory (never in CI):
  `UPDATE_ROUTE_INVENTORY=1 npx jest --maxWorkers=4 --testPathPatterns=test/unit/architecture/route-inventory.census`.
  The matrix needs a loopback `*_oauth_test` database and `--runInBand` alone (no `--maxWorkers`).
  Suite list: [TESTING.md](TESTING.md#authorization-census-and-matrix-aly-95).

## Module Pattern (FOLLOW THIS)

Every business domain in `src/modules/` has `module-name.module.ts`, `module-name.controller.ts`,
`module-name.service.ts`, `dto/` (create/update DTOs) and `infrastructure/module-name.repository.ts`.

Request flow: `Controller -> Service -> Repository -> Prisma -> Database`

- Controllers only call Services, never Repositories directly
- Services contain business logic, can call other Services
- Repositories contain Prisma queries only, no business logic
- DTOs validate input with `class-validator` decorators

## Code Style

Most-missed rules:

- Use `.js` extension on all relative imports: `import { Foo } from "./foo.service.js"`
- Files `kebab-case`; named exports only (no default exports)
- Messages for people: translate first (`await this.i18n.translate("users.not_found", { lang })`; the key must exist in the three files of `src/i18n/locales`). A key thrown as it is (`throw new NotFoundException("memories.not_found")`) reaches the client as a code
- Avoid `as any` — use proper types. Exception: `req.user` is typed as `any` in controllers

## CI/CD

- GitHub Actions deploys to Railway (HML on push to `develop`, PROD on push to `main`)
- No CI runs on PRs: run build, unit, integration and `db:migrate:test` locally before opening a PR.
  Before a push: `npm run check:push`.

## Key Architectural Notes

- **Multi-tenancy**: All data scoped by `tenant_id`, team-scoped by `team_id`
