// The DOM matchers of @testing-library/jest-dom, which setup.ts registers, added to the types of Vitest's `expect`.
// Vitest 5 no longer takes them from Jest's types, and the declaration of jest-dom for Vitest is for Vitest 4.
import type { TestingLibraryMatchers } from "@testing-library/jest-dom/matchers";

declare module "vitest" {
  interface Matchers<R extends void | Promise<void> = void | Promise<void>, T = unknown>
    extends TestingLibraryMatchers<unknown, R> {
    // Never set. Only an interface can add to Vitest's, and one without a member of its own reads as a mistake.
    readonly domMatchers?: never;
  }
}
