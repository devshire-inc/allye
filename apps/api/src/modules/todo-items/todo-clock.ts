/**
 * Injectable clock (ALY-144 AC-10): the past-date rule reads "now" only through this seam, so tests pin the UTC
 * day. The service falls back to SystemTodoClock when nothing is provided.
 */
export interface TodoClock {
  now(): Date;
}

export const TODO_CLOCK = Symbol('TODO_CLOCK');

export class SystemTodoClock implements TodoClock {
  now(): Date {
    return new Date();
  }
}
