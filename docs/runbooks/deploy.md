# Deploy

A push to `develop` deploys to staging, a push to `main` to production. Each part has its own workflow and starts only when one of
its files changes:

| Part | Workflow | Runs on |
| --- | --- | --- |
| API | `api-hml.yml`, `api-prod.yml` | Railway, from the image of `apps/api/Dockerfile` |
| MCP server | `mcp-hml.yml`, `mcp-prod.yml` | Railway |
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

## What a deploy of the API does

1. Builds the API once, so that a broken commit stops before the database changes.
2. Applies the migrations that must come first.
3. Sets the variables of the service, uploads the root, and waits for the build on Railway.
4. When a later migration is pending: waits until `/health` answers with the new commit, then applies it.

## Change the settings of the service on Railway

They are in `apps/api/.railway/railway.ts`. A deploy does not apply them: a person with access does, staging first. No other API
deploy may run in between.

1. Check out the commit that will be merged. In `apps/api`, choose the environment, and set `RAILWAY_PROJECT_NAME` to the name of
   the project.
2. `bunx railway config plan`. Read it: `apply` can remove what the file does not declare. Stop when it removes something that you
   did not expect.
3. `bunx railway config apply`, then merge directly, so that the next deploy uses the new settings.

**The first deploy from the image** changes the builder and removes the start command, so it needs these steps in each environment.

## Check a deploy

1. `/health` answers `status: ok`, the commit in `release`, and the major version of Node in `node`. The start log has the exact
   version (`node_version`).
2. Sign in to the web app, and call one MCP tool that reads and one that writes.
3. The logs since the deploy show no new error and no restart.

Production comes only after staging passed all three.

## The way back

1. In Railway, roll the service back to the deployment before. This is the fast way, and it uses the settings of that deployment.
2. Revert the commit and deploy again. When the commit changed `railway.ts`, apply the file of the commit before as described above.

A migration is never rolled back by a deploy: correct it with a new one ([apps/api/db/migrations](../../apps/api/db/migrations/README.md)).
