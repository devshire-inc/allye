# TypeScript 7 with TypeScript 6 beside it, and Vite 8

Status: accepted, January 2027.

## Context

TypeScript 7 checks and compiles much faster than the versions before it, but it does not offer the JavaScript API of the
compiler in the same form. `ts-jest`, `ts-node`, `typescript-eslint` and some of our own code and tests need that API. The web
app was built with Vite 6, and the current versions of Vite and of the test runner, Vitest, are two majors further.

## Decision

- **TypeScript 7 checks and builds, TypeScript 6 stays for the tools that need its API**, installed side by side as Microsoft
  describes. In the catalog of the root `package.json`, the name `typescript` is `@typescript/typescript6` and
  `@typescript/native` is TypeScript 7. Each app that runs `tsc` declares both.
- **TypeScript 6 goes** when those tools support TypeScript 7.
- **The web app is built with Vite 8** and takes its default browser targets.
- API tests stay on Jest; web and MCP tests run on Vitest 5.

## What follows

- `tsc` is TypeScript 7. TypeScript 6 brings a command of the same name, so `scripts/typescript-version.test.mjs` checks the
  one that each app runs, and the images of the API and of the MCP server stop when it is another version.
- The defaults that TypeScript 6 and 7 changed are set back in the configs, so each app is checked as strictly as before.
- Vitest 5 clears the calls of mocks before each test. The web app and the MCP server switch that off, so a check that something
  was not called still covers what ran before the test.
- Browsers older than Chrome and Edge 111, Firefox 114 and Safari 16.4 are no longer supported.

## Other ways that we looked at

- **TypeScript 6 only:** one compiler, but not the current one.
- **Vite 6.4:** a smaller change, but it gets security fixes only.
