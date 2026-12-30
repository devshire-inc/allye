/**
 * Injectable application clock (ALY-193 D-11): every expiry comparison of the hook paths reads "now" here and
 * passes it to the database as a parameter, never the database's now(), so boundaries are testable.
 */
export interface HookClock {
  now(): Date;
}

export const HOOK_CLOCK = Symbol("HOOK_CLOCK");

export class SystemHookClock implements HookClock {
  now(): Date {
    return new Date();
  }
}
