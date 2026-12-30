import { act } from "@testing-library/react";
import { vi } from "vitest";

/** A fake clock that also runs by itself, so `waitFor` works as usual. Call it before the render; end with `vi.useRealTimers()`. */
export const startRunningClock = () => vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 5 });

/** Lets `ms` go by on that clock, with the timers and promises due in it, without a real wait. */
export const passTime = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
