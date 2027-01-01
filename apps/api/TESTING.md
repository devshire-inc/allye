# Testing Guide (API)

## Quick Reference

### Running Tests

```bash
# Single test file
bunx jest --testPathPatterns="smart-memory.service.spec"

# All unit tests
bun run test:unit

# Coverage report
bun run test:cov
```

> **Important:** Use `--testPathPatterns` (plural) — the singular `--testPathPattern` was removed in Jest 30 and fails. While iterating, prefer the unit/integration scripts or a single path pattern.

> **CPU limit:** `jest.config.js` limits Jest to 4 processes: do not raise it, keep any other parallel tool at 4 jobs, and never run two test suites or builds at the same time.

All test commands:

```bash
bun run test                 # Run all tests
bun run test:unit            # Unit tests only (src/test/unit/)
bun run test:integration     # Integration tests only (src/test/integration/)
bun run test:e2e             # E2E tests only (src/test/e2e/)
bun run test:watch           # Watch mode
bun run test:cov             # Coverage report

# Single test file
bunx jest --testPathPatterns="smart-memory"

# Single test case
bunx jest --testPathPatterns="smart-memory" -t "creates a new memory"
```

Test config: `jest.config.js` (rootDir: `src`, ts-jest transform, node environment). Path alias `src/*` mapped to `<rootDir>/*`. Setup file: `src/test/setup.ts`.

Tests with special needs:

- `src/test/unit/database/database-tls.spec.ts`, `prisma-tls.spec.ts` and `scripts/db/migrate.test.cjs` start a TLS server
  on `127.0.0.2` and make their certificates with the `openssl` command. Linux answers on that address without any setup;
  on macOS run `sudo ifconfig lo0 alias 127.0.0.2` first.

### Integration tests with a database

They need PostgreSQL 16 with pgvector on this computer (`127.0.0.1`), and a database whose name ends in `_oauth_test`. Without
an address they are skipped, in CI they fail. Every file gets its own copy of that database
(`src/test/database-environment.cjs`), so no other program may be connected to it:

```bash
export DATABASE_URL=postgresql://postgres:test@127.0.0.1:5432/allye_oauth_test OAUTH_DATABASE_URL=postgresql://postgres:test@127.0.0.1:5432/allye_oauth_test
node scripts/oauth-v2/database.cjs prepare     # creates the database, once and after a change of the schema
bun run test:integration --forceExit
```

### Test File Placement

```
src/test/unit/{module}/{file}.spec.ts
```

Tests live in `src/test/unit/` mirroring the source tree. Files use `.spec.ts` extension.

Mirror the source structure:
- Source: `src/modules/auth/services/auth.service.ts`
- Test: `src/test/unit/modules/auth/services/auth.service.spec.ts`

### Test Helpers

| Helper | Location | Purpose |
|--------|----------|---------|
| `createMockModule()` | `src/test/mocks.ts` | Auto-generates jest.fn() for all provider methods |
| `createMockI18nService()` | `src/test/mocks.ts` | Mock i18n with passthrough translation |
| `createMockLoggerService()` | `src/test/mocks.ts` | Mock logger (silent) |
| `createMockPrismaService()` | `src/test/mocks.ts` | Mock Prisma client |
| Factory functions | `src/test/factories.ts` | Create mock entities (createUser, createTenant, etc.) |

### Mocking

- Create mock factories as plain functions: `const createMockRepo = () => ({ method: jest.fn() })`
- Shared mocks in `src/test/mocks.ts` (`createMockI18nService`, `createMockLoggerService`, `createMockRequest`)
- Shared factories in `src/test/factories.ts` (e.g., `createMockTask()`, `createMockUser()`)
- Factories accept `Partial<Entity>` overrides: `createMockUser({ name: 'Custom' })`
- External libs mocked with `jest.mock(...)` at top of file
- Use `jest.clearAllMocks()` in `beforeEach` (configured in setup.ts)

### Test Environment

Setup file (`src/test/setup.ts`) sets `NODE_ENV=test` and provides mock env vars (`ENCRYPTION_KEY`, `SUPABASE_URL`, etc.).

### Authorization census and matrix (ALY-95)

| Suite / file | Kind | Purpose |
|--------------|------|---------|
| `src/test/unit/architecture/route-inventory.census.spec.ts` | unit, static | Live walk over `AppModule` (method, full `/api` path, controller, guards, permissions) must equal `src/test/fixtures/route-inventory.json` |
| `src/test/unit/architecture/route-disposition.census.spec.ts` | unit, static | Every handler without handler-level permission metadata has a reviewed disposition and closed-list reason, or a matrix `coverageId`; checks the union of the matrix files' `DECLARED_CASE_IDS` against the inventory |
| `src/test/unit/architecture/mcp-delegation-allowlist.census.spec.ts` | unit, static | Every MCP delegation allowlist entry has a registered handler that runs `AuthGuard` |
| `src/test/unit/architecture/validation-bypass.census.spec.ts` | unit, static | Whole-object `@Body()` / `@Query()` not typed as a DTO class must be in `BYPASS_EXEMPTIONS` with a reason |
| `src/test/unit/architecture/raw-sql-predicate.census.spec.ts` | unit, static | Raw SQL with similarity / full-text operators needs a `tenant_id` predicate in the same literal, or an exemption with a reason |
| `src/test/integration/modules/authz-matrix/` | integration, real DB | `authz-matrix.harness.ts` plus `bola`, `bfla`, `team-header`, `search-tenancy` and `mass-assignment` matrices (`*.matrix.integration.spec.ts`); pinned deviations live in `known-gaps.ts` |
| `src/test/support/route-census.ts` | helper | `collectControllers`, `buildInventory`, `diffInventory`, `mergeInventory`, `serializeInventory` shared by the censuses |

The five unit censuses run with the normal unit command. The matrix runs only against a disposable loopback database
whose name ends `_oauth_test` with `DATABASE_URL` equal to `OAUTH_DATABASE_URL`; `describeDb` skips the files when
`OAUTH_DATABASE_URL` is unset and fails them when `CI` is set without it. Run the DB specs with `--runInBand` alone,
because Jest 30 rejects it combined with `--maxWorkers`:

```bash
bunx jest --runInBand --testPathPatterns=integration/modules/authz-matrix
```

### Key Patterns

#### Spec Structure (Test.createTestingModule)

```typescript
// src/test/unit/modules/memories/smart-memory.service.spec.ts
import { Test, TestingModule } from '@nestjs/testing';

describe('SmartMemoryService', () => {
  let service: SmartMemoryService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SmartMemoryService,
        { provide: MemoriesRepository, useValue: mockRepo },
      ],
    }).compile();
    service = module.get<SmartMemoryService>(SmartMemoryService);
  });

  it('does something specific', async () => {
    mockRepo.create.mockResolvedValue({ id: 'mem-1' });
    const result = await service.save(userId, dto);
    expect(result).toEqual(expect.objectContaining({ action: 'created' }));
  });
});
```

#### Service Tests
```typescript
import { createMockModule } from '../../../../mocks';

const { module, mocks } = await createMockModule(MyService, [Dep1, Dep2]);
const service = module.get<MyService>(MyService);
```

#### Controller Tests (with Guard Overrides)
```typescript
const moduleRef = await Test.createTestingModule({
  controllers: [MyController],
  providers: [{ provide: MyService, useValue: mockService }],
})
  .overrideGuard(AuthGuard).useValue({ canActivate: () => true })
  .overrideGuard(PermissionsGuard).useValue({ canActivate: () => true })
  .compile();
```

#### Repository Tests
```typescript
const mockDb = {
  myModel: { findMany: jest.fn(), create: jest.fn(), update: jest.fn(), delete: jest.fn() },
  $transaction: jest.fn(async (fn) => fn(mockDb)),
};
```

### Coverage

- **Minimum threshold:** 50% (branches, functions, lines, statements), `coverageThreshold` in `jest.config.js`. Run by hand.
