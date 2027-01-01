# One Node version, and Bun only as package manager

Status: accepted, December 2026.

## Context

Each app had its own tools: another Node version for the API than for the web tests, npm in one folder and Bun in another, and two
kinds of lockfile. Installing failed because of these differences, not because of the code.

## Decision

- **Node 26.15.1 everywhere.** It is the active LTS until 2027-10-20 and gets security updates until 2029-04-30. The desktop app
  runs on the Node that Electron ships; that is the only exception.
- **Bun 1.5.0 installs packages and starts scripts. No program runs on the Bun runtime.** NestJS, Prisma and Electron are tested
  by their makers on Node.
- One lockfile, `bun.lock`. Every install in CI and in the image is frozen.
- Packages are laid out in one folder (`linker = "hoisted"`), because Electron and the API are built with that layout.
- Install scripts run only for the packages in `trustedDependencies`.

## What follows

- A new version is changed in one place, and `scripts/check-tools.mjs` refuses a copy that differs.
- `scripts/patches/` holds a small correction of `fd-slicer`: without it, the install of Electron 33 ends on Node 26 before the
  program is unpacked, and reports no error. Remove it when no package of the lockfile needs `fd-slicer`.
- Bun reads the `.env` of a folder only for programs on its own runtime. `bunfig.toml` switches that off in the root, but Bun does
  not look at that file from the folder of an app. So no script may use the Bun runtime; `scripts/check-tools.test.mjs` checks it.

## Other ways that we looked at

- **The LTS before, version 24:** already in maintenance, and the speed tests of the web app need 26.
- **pnpm:** works as well, but the web and desktop apps already used Bun. **npm:** slower, and no shared version catalog.
