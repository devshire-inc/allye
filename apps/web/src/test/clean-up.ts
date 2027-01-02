import { afterAll, vi } from "vitest";

// The tests were written when `vi.restoreAllMocks()` also cleared the calls and the implementation of every `vi.fn()`. Since
// Vitest 4 it only puts back `vi.spyOn` spies, so a test could see the calls of the one before it.
const restoreSpies = vi.restoreAllMocks.bind(vi);
vi.restoreAllMocks = () => {
  vi.resetAllMocks();
  return restoreSpies();
};

// A timer left running by a file would fire after its page is closed and fail the run.
const timers = new Set<ReturnType<typeof setTimeout>>();
for (const name of ["setTimeout", "setInterval"] as const) {
  const original = globalThis[name];
  const tracked = (...args: unknown[]) => {
    const timer = Reflect.apply(original, globalThis, args) as ReturnType<typeof setTimeout>;
    timers.add(timer);
    return timer;
  };
  globalThis[name] = Object.defineProperties(tracked, Object.getOwnPropertyDescriptors(original)) as never;
}

// The first hook registered is the last to run.
afterAll(async () => {
  vi.useRealTimers();
  await vi.dynamicImportSettled();
  timers.forEach((timer) => clearTimeout(timer));
});
