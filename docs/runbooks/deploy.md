# Deploy

A push to `develop` deploys to staging, a push to `main` to production. Each part has its own workflow and starts only when one of
its files changes:

| Part | Workflow | Runs on |
| --- | --- | --- |
| API | `api-hml.yml`, `api-prod.yml` | Railway, from the image of `apps/api/Dockerfile` |
| MCP server, staging | `mcp-hml.yml` | Railway, from the image of `apps/mcp/Dockerfile` |
| MCP server, production | `mcp-prod.yml` | Railway, from `apps/mcp-py` (Python) |
| Web app | `web.yml` | Cloudflare Pages |

The API and the web app also deploy when a shared file of the root changes (`package.json`, `bun.lock`, `bunfig.toml`,
`.node-version`, `tsconfig.base.json`). GitHub compares at most 300 files of a push: after a larger one, start the workflow by hand.

## The image of the API

The build folder is the root of the repository, because the image needs `bun.lock`. `.railwayignore` limits what is uploaded and
`.dockerignore` what the build sees: both are lists of what may go in. A new file that the image needs must be in the Dockerfile and
in both lists. The image runs `node dist/main` as the user `node`, and holds no secret.

`EMBEDDING_PROVIDER=openrouter` makes the API read two files from its folder at the start:
`scripts/memory-eval/attestation/embedding-openrouter.json` and `scripts/memory-eval/reports/parity.md` (in `apps/api`). Neither
exists today, so neither is in the image. Whoever adds such a record adds both paths, in the same change, to the Dockerfile,
`.dockerignore` and `.railwayignore`: without them the API does not start with that setting.

Try it from the root, with a throwaway PostgreSQL on this computer:

```bash
docker build -f apps/api/Dockerfile -t allye-api .
node scripts/start-image.mjs allye-api postgresql://postgres:test@127.0.0.1:5432/postgres
```

## The MCP server

Staging runs `apps/mcp`. Production still runs `apps/mcp-py`; a later change moves it to `apps/mcp`, and the Python server is
deleted after seven days of production on the new one.

A deploy to staging sets the variables of the service ([what they mean](../../apps/mcp/docs/configuration.md)) and uploads the
root, limited by `.railwayignore`. The workflow also starts for the shared files of the root, `.dockerignore` and
`.railwayignore`. Build the image from the root with `docker build -f apps/mcp/Dockerfile -t allye-mcp .`.

### Once, before the first deploy of `apps/mcp` to staging

A person with access changes the settings of the staging service by hand, directly before the merge. No other MCP deploy may
run in between. Do not apply this file to production now.

1. Check out the commit that will be merged and run `bun install` in the root.
2. In `apps/mcp`, choose the **staging** environment, and set `RAILWAY_PROJECT_NAME` to the name of the project.
3. `bunx railway config plan`. The only change expected is `dockerfilePath`. Stop when it shows anything else.
4. `bunx railway config apply`, then merge directly.

To go back, use the rollback in Railway ([The way back](#the-way-back)).

## What a deploy of the API does

1. Builds the API once, so that a broken commit stops before the database changes.
2. Applies the migrations that must come first.
3. Sets the variables of the service, uploads the root, and waits for the build on Railway.
4. When a later migration is pending: waits until `/health` answers with the new commit, then applies it.

## Change the settings of the API service on Railway

They are in `apps/api/.railway/railway.ts`. A deploy does not apply them: a person with access does, staging first. No other API
deploy may run in between.

1. Check out the commit that will be merged. In `apps/api`, choose the environment, and set `RAILWAY_PROJECT_NAME` to the name of
   the project.
2. `bunx railway config plan`. Read it: `apply` can remove what the file does not declare. Stop when it removes something that you
   did not expect.
3. `bunx railway config apply`, then merge directly, so that the next deploy uses the new settings.

**The first deploy from the image** changes the builder and removes the start command, so it needs these steps in each environment.

## Check a deploy

For the API and the web app:

1. `/health` answers `status: ok`, the commit in `release`, and the major version of Node in `node`. The start log has the exact
   version (`node_version`).
2. Sign in to the web app, and call one MCP tool that reads and one that writes.
3. The logs since the deploy show no new error and no restart.

For the MCP server:

1. `/health` answers `{"status":"ok","transport":"http"}`. For `apps/mcp`, the log has `Allye MCP server <version> started`.
2. With a client that is already signed in, call `initialize`, one tool that reads and one that writes.
3. The logs since the deploy show no new error and no restart.

Production comes only after staging passed these checks.

## Search the logs of the MCP server

These are the lines of `apps/mcp`, typed into the log search of Railway. A request line has the `route` (such as `/mcp`, or
`unmatched`), never the full path.

| Search | What it finds |
| --- | --- |
| `@level:error` | Errors |
| `"MCP 503"` | Each 503 that the server created, with `site`, `cause`, `request_id` and, for API calls, the route in `endpoint` |
| `"allye_503_total"` | The counter line of each of them |
| `@cause:connect_error` | One cause; also `@site:api_client` |
| `@request_id:<id>` | The request id that a 503 answer gave |
| `@route:/mcp @status:401` | Requests by route and status |
| `@correlation_id:<id>` | A request that sent `X-Correlation-ID` or `X-Request-ID` |
| `"A tool call failed"` | Tool errors, with `tool`, `error_type` and `status` |

A start that fails writes `Allye MCP server cannot start:` and the reason.

## The way back

1. In Railway, roll the service back to the deployment before. This is the fast way, and it uses the settings of that deployment.
2. Revert the commit and deploy again. When the commit changed `railway.ts`, apply the file of the commit before as described above.

A migration is never rolled back by a deploy: correct it with a new one ([apps/api/db/migrations](../../apps/api/db/migrations/README.md)).
