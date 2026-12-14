/**
 * Abstraction over "the current time". Global Constraint: no module in
 * apps/api/src outside this file may call `new Date()`/`Date.now()` to mean
 * "right now" — every service that needs the current time takes a `Clock`
 * parameter instead, so tests can control time deterministically with
 * {@link ManualClock} rather than racing a real clock.
 */
export interface Clock {
  now(): Date;
}

/** Real wall-clock time. Used only by the process entrypoint (server.ts). */
export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }
}

/**
 * Fully deterministic clock for tests. Defensively copies the `Date` it is
 * given (constructor, `set`) and the `Date` it returns from `now()`, so
 * nothing external can mutate its internal state through an aliased `Date`
 * instance.
 */
export class ManualClock implements Clock {
  private current: Date;

  constructor(initial: Date) {
    this.current = new Date(initial.getTime());
  }

  now(): Date {
    return new Date(this.current.getTime());
  }

  advance(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }

  set(date: Date): void {
    this.current = new Date(date.getTime());
  }
}
