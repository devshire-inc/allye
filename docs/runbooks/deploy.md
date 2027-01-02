# Deploy

A push to `develop` deploys to staging, a push to `main` to production. Each part has its own workflow and starts only when one of
its files changes:

| Part | Workflow | Runs on |
| --- | --- | --- |
| API | `api-hml.yml`, `api-prod.yml` | Railway, from the image of `apps/api/Dockerfile` |
| MCP server, staging | `mcp-hml.yml` | Railway, from the image of `apps/mcp/Dockerfile` |
| MCP server, production | `mcp-prod.yml` | Railway, from the image of `apps/mcp/Dockerfile` |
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

Staging and production run `apps/mcp`.

A deploy sets the variables of the service ([what they mean](../../apps/mcp/docs/configuration.md)) and uploads the
root, limited by `.railwayignore`. The workflow also starts for the shared files of the root, `.dockerignore` and
`.railwayignore`. Build the image from the root with `docker build -f apps/mcp/Dockerfile -t allye-mcp .`.

### Once, before the first deploy of `apps/mcp` to an environment

A person with access changes the settings of the service of that environment by hand, directly before the merge. No other MCP
deploy may run in between.

1. Check out the commit that will be merged and run `bun install` in the root.
2. In `apps/mcp`, choose the environment, and set `RAILWAY_PROJECT_NAME` to the name of the project.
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

## Sign-up, the human check and the daily AI budget

### The settings of the API

[env.example](../../apps/api/env.example) says what each one means. These four must exist in both GitHub environments, staging and
production, before a deploy. A name without a value yet holds the word `unset`; a missing name stops the deploy.

| Name | Kind | Value |
| --- | --- | --- |
| `SIGNUP_OPEN` | Variable | `true` or `false` |
| `AI_BUDGET_MODE` | Variable | `count` or `enforce` |
| `CHALLENGE_PAGE_URL` | Variable | The https address of the page that shows the human check |
| `TURNSTILE_SECRET_KEY` | Secret | The secret key of the Turnstile widget on that page |

`unset` does not remove a value that is already on the Railway service.

These are numbers, set by hand on the Railway service only, never in GitHub or in this repository. A deploy does not touch them:

- New accounts in 24 hours: `SIGNUP_DAILY_MAX_PER_ADDRESS`, `SIGNUP_DAILY_MAX_PER_NETWORK`, `SIGNUP_DAILY_MAX_PER_DOMAIN` and
  `SIGNUP_DAILY_MAX_TOTAL`. All four are needed while sign-up is open.
- Estimated AI tokens a day: `AI_BUDGET_DAILY_FREE`, `AI_BUDGET_DAILY_FREE_NEW`, `AI_BUDGET_DAILY_FREE_TOTAL` and
  `AI_BUDGET_DAILY_PER_PERSON`. Set all four or none; `enforce` needs them.

In the cloud, the API does not start when sign-up is open and one of these is not so:

- `CHALLENGE_PAGE_URL` and `TURNSTILE_SECRET_KEY` are set.
- `AUTH_OWN_MAIL_ENABLED` is on and `AUTH_LEGACY_SUPABASE_TOKENS_ENABLED` is off.
- The four limits for new accounts are set.

It also does not start with only one of the two settings of the human check, or with `AI_BUDGET_MODE=enforce` while
`RERANK_ENABLED` is not `false`. The start log names the setting. A server with `ALLYE_DEPLOYMENT=self_hosted` has no human check, no
limits for new accounts and no AI budget; `SIGNUP_OPEN` counts there too.

### The settings of the sign-in provider

Change them in Supabase only after the API that signs in with its secret key is live in that environment: before that, password
sign-in would stop. Staging first, in this order:

1. Keep sign-up allowed, e-mail confirmation on, and Google, GitHub and e-mail as the only ways in. Anonymous and phone sign-in are off.
2. Add a send-email hook that sends nothing. The API sends all mail itself.
3. Add a before-user-created hook that lets only Google and GitHub through. It refuses every other way with exactly this answer, which
   the check script looks for:

   ```json
   { "error": { "http_code": 403, "message": "New accounts are made by the server only." } }
   ```

4. Turn on the CAPTCHA protection with Turnstile. Use the secret key of a second widget, not the one of `TURNSTILE_SECRET_KEY`.
5. Run the check script, now and after every later change of these settings. In `apps/api`:

   ```bash
   SUPABASE_URL=... SUPABASE_ANON_KEY=... SUPABASE_SERVICE_ROLE_KEY=... CONFIRM="<host of SUPABASE_URL>" \
     node scripts/ops/check-sign-in-provider.cjs --mailbox <address you can read>
   ```

   It makes a test user and deletes it. No line may say `FAILED`, and the mailbox must stay empty: the script cannot see mail. When
   it could not delete a test user, delete the users with `+check-` in the address by hand. Keep the keys out of the shell history.
6. Try by hand: sign in with a code, with a password, with Google and with GitHub; accept an invitation; change and reset a password;
   set up two-step sign-in; end all sessions.

### Open sign-up

1. Deploy the API and the web app with `SIGNUP_OPEN=false` and `AI_BUDGET_MODE=count`.
2. When the web app shows the human check, set `CHALLENGE_PAGE_URL` and `TURNSTILE_SECRET_KEY` in GitHub and deploy. Then
   `GET /api/auth/challenge` answers the address, and a code arrives after the check.
3. Change the settings of the sign-in provider, as above. Go on only when the script passed in this environment.
4. Set the numbers of the AI budget on Railway. Look at two weeks of use in the table `ai_usage_daily`, correct the numbers, then set
   `AI_BUDGET_MODE=enforce` and deploy.
5. Set the four limits for new accounts on Railway, run the script again, then set `SIGNUP_OPEN=true` and deploy.
6. Make an account with a new address, with a code and with Google or GitHub.

### Close sign-up

Set `SIGNUP_OPEN` to `false` in GitHub, not to `unset`, and start the workflow of the API by hand. When it must be at once, set it on
the Railway service as well; without the change in GitHub, the next deploy would open it again. People with an account sign in as always,
and invitations to an organization still work.

To turn the human check off, close sign-up first. Then store `unset` for both of its settings in GitHub and delete both on the Railway
service in one change. To stop the AI budget from refusing, set `AI_BUDGET_MODE=count`.

### Change a limit or a budget

Change the number on the Railway service, which starts the API again. Use of the day stays counted.

### What to search for in the logs of the API

| Search | What it means |
| --- | --- |
| `"signup.created"`, `"signup.refused"` | A new account, with `way`; a refusal after the address was proved, with `reason` |
| `"signup.daily_limit_reached"` | No more new accounts today |
| `"signup.challenge_failed"` | A human check that did not pass, with `reason`; as an error, the check could not be done |
| `"ai_budget.reached"` | A budget is used up, with `scope`. With `"mode":"count"` nothing was refused |
| `"ai_budget.free_pool"` | The common budget of the free organizations is used up to `percent` |
| `"ai_budget.unavailable"` | The budget could not be read: free organizations get no AI, paying ones go on |

## Team billing

The API takes no payment. A separate billing service does, and tells the API with signed statements what an organization paid for
([why](../adr/signed-entitlements-and-read-only.md)). Without the settings below there is no billing: its routes answer 404, no
organization is read-only, and no request goes out. A server with `ALLYE_DEPLOYMENT=self_hosted` never reads them.

### The settings of billing

Each GitHub environment, staging and production, has its own values and its own keys. Never store them for the whole repository.

| Name | Kind | Value |
| --- | --- | --- |
| `BILLING_URL` | Variable | The https address of the billing service, without a path |
| `BILLING_ENTITLEMENT_PUBLIC_KEYS` | Variable | A JSON list of `{ kid, generation, x }`: the public keys of its statements |
| `BILLING_READ_ONLY_ENFORCED` | Variable | `true` or `false` |
| `BILLING_REQUEST_SIGNING_KEY` | Secret | The private key, as a JWK with a `kid`, that signs the requests of this API |

Set all four or none. A name without a value yet holds the word `unset`; for these four a missing name counts as `unset` and only gives
a warning. An incomplete set or a wrong value stops the deploy before the migrations, and the start of the API. The message names
the setting, never its value.

### Turn billing on

1. Deploy the API without the settings. Nothing changes.
2. Store the four in GitHub, with `BILLING_READ_ONLY_ENFORCED=false`, and deploy.
3. `GET /api/billing` answers a signed-in person. Buy a plan as a test: the log shows `"entitlement.applied"`, and the organization
   has the plan and its seats.
4. Set `BILLING_READ_ONLY_ENFORCED=true` and deploy.

Production comes only after staging passed these steps.

### Change a key

- **The key of the statements:** add the new public key to the list with the next `generation`, next to the old one, and deploy. Then
  the billing service signs with the new one. Remove the old key from the list a day later and deploy again. After a theft, leave
  the old key out from the start. A statement of a higher generation always wins, so what a thief sent before does not stay.
- **The key of the requests:** the billing service must know the new public key before the API signs with it. Then change the secret
  in GitHub and deploy.

### Stop refusing writes

Set `BILLING_READ_ONLY_ENFORCED` to `false` in GitHub, not to `unset`, and start the workflow of the API by hand. When it must be at
once, set it on the Railway service as well; without the change in GitHub, the next deploy would refuse again. Plans, seats and dates
stay as they are.

### Turn billing off

1. End the running subscriptions in the billing service first. Without billing the API cannot ask about them any more, and does not
   stop a person who deletes an account while a subscription goes on.
2. Store `unset` for all four in GitHub and delete all four on the Railway service in one change. `unset` alone does not remove a value
   that is already there.

After that the billing routes answer 404 and nobody is refused a write. Stored plans and seats stay.

### What to search for in the logs of billing

| Search | What it means |
| --- | --- |
| `"entitlement.applied"` | A statement changed or confirmed an organization, with `revision`, `generation` and `plan` |
| `"entitlement.rejected"` | A statement was refused, with `reason`. Look at the keys and addresses on both sides. With `unknown_organization`, the billing service does not know an organization that pays: nothing was changed |
| `"entitlement.stale"` | The grace of an organization is over, but its state is too old to make it read-only. The billing service must send a new statement |
| `"billing.unavailable"` | A request got no valid answer, with `reason`; as an error, for 10 minutes or more. Plans and seats stay |
| `"billing.job_failed"` | A job of billing did not finish, with `job` and `code` |
| `"billing.grace_notice_failed"`, `"mail_failed"` | The owner did not get the mail about the grace |
| `"organization.read_only_started"` | The first refused write of a read-only organization, in each process |

## Passkeys

A person can sign in and confirm actions with a passkey ([why](../adr/passkeys.md)). A passkey works only on the host that made it.

### The setting

`PASSKEY_RP_ID` of the API holds that host. Each environment stores it in GitHub under its own name:

| Environment | Stored in the GitHub environment as | Value |
| --- | --- | --- |
| Staging | The secret `PASSKEY_RP_ID_HML` | The exact host of the web app, as in `WEB_ORIGIN_HML`, or `unset` |
| Production | The variable `PASSKEY_RP_ID` | The exact host of the web app, or `unset` |

The host is written without `https://`, a port or a path. Store a value before the next deploy: a missing name or any other value
stops the deploy before the migrations. `unset` keeps passkeys off and does not remove a value that is already on the Railway service.

The API does not start with another host than the one of `FRONTEND_URL`, nor with passkeys and `AUTH_LEGACY_SUPABASE_TOKENS_ENABLED`
both on. The mail about an added or removed passkey needs `AUTH_OWN_MAIL_ENABLED`; with it off the start log warns
`passkey_notice_unavailable`. A self-hosted server sets `PASSKEY_RP_ID` in its own settings ([env.example](../../apps/api/env.example)).

### Check passkeys after a deploy

1. `GET /api/auth/passkeys/availability` answers `enabled: true`, or `false` with `unset`.
2. When passkeys are on: add one in Settings > Security, sign out, and sign in with it. The mail about the new passkey arrives, and
   the log shows `"auth.passkey"`.
3. Before the first release to production, repeat step 2 on staging in the installed web app on a real iPhone and a real Android
   phone, and in Chrome and Safari on a computer.

### Turn passkeys off (the way back)

Who loses what:

- The stored passkeys stay and count for nothing. No passkey button or card shows.
- People sign in with a password, a mailed code, Google or GitHub. Those with an authenticator app keep it.
- People who have only a passkey, in an organization that requires two-step verification, must set up an authenticator app. **Until
  they do, their password, mailed code, Google or GitHub alone is enough to set one up.**

Before you turn them off, count these people, and tell them and their administrators to set up an authenticator app. Run this in the
SQL editor of Supabase, with the host of the environment. For a list instead of a number, select `u.email` instead of `count(*)`.

```sql
SELECT count(*)
  FROM public.users u
 WHERE u.status = 'active'
   AND EXISTS (SELECT 1 FROM public.passkeys p WHERE p.user_id = u.id AND p.rp_id = '<host>')
   AND EXISTS (SELECT 1 FROM public.tenant_users m JOIN public.tenants t ON t.id = m.tenant_id
                WHERE m.user_id = u.id AND m.status = 'active'
                  AND t.status IN ('active', 'trial', 'expired') AND t.mfa_required)
   AND NOT EXISTS (SELECT 1 FROM auth.mfa_factors f
                    WHERE f.user_id::text = u.id AND f.factor_type = 'totp' AND f.status = 'verified');
```

Then store `unset` in GitHub and delete `PASSKEY_RP_ID` on the Railway service in one change. The API starts again. Without the
change in GitHub, the next deploy would turn passkeys on again.

A rollback to a version without passkeys has the same effect on people, so count them first then too. The table can stay: never run
`down.sql` of its migration for the way back, because it deletes every passkey.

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

Before the API goes back to a version that does not sign in with its secret key, close sign-up and turn off the CAPTCHA protection of
the sign-in provider. Otherwise nobody can sign in with a password.

A migration is never rolled back by a deploy: correct it with a new one ([apps/api/db/migrations](../../apps/api/db/migrations/README.md)).
