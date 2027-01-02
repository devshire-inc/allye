// @v2/patterns public surface (ALY-70, D-01, D-03): presentational patterns built on @v2/ui and tokens;
// screens wire them to hooks. One `export *` per pattern folder; each folder's index.ts is its API.
// Every runtime export needs a test in <folder>/__tests__/ and a use in the dev gallery's section file
// named after its folder (__tests__/definition-of-done.test.ts, AC-12). Folder barrels use named exports
// only: internals (editors' state, helpers, patterns/shared) never reach this barrel.
// Deep imports used by patterns production code (not in the @v2/ui barrel; documented by ALY-70.8):
// @v2/ui/cn, @v2/ui/focus, @v2/ui/pill-tone (PILL_TONE_BG), @v2/ui/errors/to-user-error (sanitizeUserError,
// cleanUserText, isUserError) and @v2/tokens/scales (MD_MEDIA_QUERY, DURATIONS_MS, EASING).
export * from "./document";
export * from "./board";
export * from "./graph";
export * from "./composer";
export * from "./filter-bar";
export * from "./property-panel";
export * from "./editor";
export * from "./tree";
export * from "./todo";
export * from "./sortable-list";
export * from "./media";
export * from "./reauth";
export * from "./code-input";
