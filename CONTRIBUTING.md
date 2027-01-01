# Contribute to Allye

Thank you for your help. This page is the short way from a clone to a merged pull request.

- **A bug or an idea:** open an issue with its form. For a larger change, open the issue first, so we agree on the way.
- **A security weakness:** never in public. Report it in private: [SECURITY.md](SECURITY.md).

## Set up

You need Node and Bun in the versions of [`.node-version`](.node-version) and of `packageManager` in
[`package.json`](package.json). With [mise](https://mise.jdx.dev), `mise install` gets both. Then:

```bash
bun install
bun run test
```

Do not use npm, pnpm or yarn: the only lockfile is `bun.lock`, and an install with another tool stops.

## Make a change

1. Start a branch from `develop`.
2. Follow [AGENTS.md](AGENTS.md) (web and desktop) or [apps/api/AGENTS.md](apps/api/AGENTS.md) (API). They are for people and
   for coding agents.
3. Write a test that fails without your change: [TESTING.md](TESTING.md).
4. Commit, then run `bun run check:push`. It checks the parts that you changed.
5. Open the pull request to `develop`.

`lint` fails only on new findings. The ones of before are in the `eslint-suppressions.json` of each app: never add one there.
When you correct one, run `bun run lint --prune-suppressions` in that app and commit the shorter file.

## The checks of a pull request

GitHub runs lint, types, tests and build of the parts that you changed, and a scan of the code. The check named `check` must
be green. It uses no secret, so it also runs for a fork; the first time, a maintainer has to allow it.

A new package needs a reason in the pull request. Install scripts run only for the packages in `trustedDependencies` of
`package.json`.

## License

Allye has the [Elastic License 2.0](LICENSE). By the terms of GitHub, a contribution has the license of the repository.
