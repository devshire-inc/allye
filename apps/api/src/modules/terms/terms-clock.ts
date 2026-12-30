/** Injectable clock for the NULL-IP burst window; tests provide a fake. */
export interface TermsClock {
  now(): number;
}

export const TERMS_CLOCK = Symbol("TERMS_CLOCK");

export class SystemTermsClock implements TermsClock {
  now(): number {
    return Date.now();
  }
}
