import { mocks } from "@vitest/spy";
import { afterAll, vi } from "vitest";

// One process runs many test files, each with a new page and its modules loaded again (vitest.config.ts). Node's own
// objects, the libraries and what Vitest remembers stay, so this file notes how things were when a test file starts and
// puts them back when it ends. A test still cleans up after itself; here is what keeps a slip inside its own file.

type Timer = ReturnType<typeof setTimeout>;
const shared = globalThis as { __testTimers?: Set<Timer> };

/** Every timer of the file, to stop the ones left running: they would fire in the middle of the next file. */
function trackTimers(): Set<Timer> {
  const timers = new Set<Timer>();
  for (const name of ["setTimeout", "setInterval"] as const) {
    const original = globalThis[name];
    const tracked = (...args: unknown[]) => {
      const timer = Reflect.apply(original, globalThis, args) as Timer;
      timers.add(timer);
      return timer;
    };
    globalThis[name] = Object.defineProperties(tracked, Object.getOwnPropertyDescriptors(original)) as never;
  }
  return timers;
}
const timers = (shared.__testTimers ??= trackTimers());
timers.clear();

const objects: object[] = [globalThis, URL, process.env, console, Date, Math];
const before = objects.map((object) => new Map(Reflect.ownKeys(object).map((key) => [key, Object.getOwnPropertyDescriptor(object, key)!])));

function putBack(): void {
  objects.forEach((object, i) => {
    for (const key of Reflect.ownKeys(object)) if (!before[i].has(key)) Reflect.deleteProperty(object, key);
    for (const [key, was] of before[i]) {
      const now = Object.getOwnPropertyDescriptor(object, key);
      if (!now || now.value !== was.value || now.get !== was.get) Reflect.defineProperty(object, key, was);
    }
  });
}

// The first hook registered is the last to run.
afterAll(async () => {
  vi.useRealTimers();
  await vi.dynamicImportSettled(); // a lazy import still on its way would hold the process for up to a minute
  timers.forEach((timer) => clearTimeout(timer));
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  // Vitest restores every spy it remembers again after this and in later files, with functions of this page and clock.
  mocks.clear();
  putBack();
});
