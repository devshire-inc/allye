import { configure, getConfig } from "@testing-library/react";

const LIBRARY_INTERVAL = 50;
const FIRST_INTERVAL = 5;

/**
 * `waitFor` and `findBy` look again when the page changes, or every 50 ms. A hook test changes no page, so each wait
 * slept for 50 ms. Here they look every 5 ms, but never spend more than a fifth of the time looking: after a slow look
 * (a role query on a large screen) the next one waits four times as long as that look took, up to the usual 50 ms.
 */
export function installFastWaitFor(): void {
  const { asyncWrapper } = getConfig();
  const now = performance.now.bind(performance);
  configure({
    asyncWrapper: (run) =>
      asyncWrapper(() => {
        // `waitFor` sets its interval while `run` is on the stack, so nothing else sees this version.
        const original = globalThis.setInterval;
        const faster = (look: () => void, ms?: number) => {
          if (ms !== LIBRARY_INTERVAL) return original(look, ms);
          let next = 0;
          return original(() => {
            const start = now();
            if (start < next) return;
            look();
            const end = now();
            next = end + Math.min(4 * (end - start), LIBRARY_INTERVAL);
          }, FIRST_INTERVAL);
        };
        globalThis.setInterval = faster as typeof setInterval;
        try {
          return run();
        } finally {
          globalThis.setInterval = original;
        }
      }),
  });
}
