import { describe, expect, it } from 'vitest';
import { ManualClock } from './clock.js';

describe('ManualClock', () => {
  it('returns the initial time until advanced', () => {
    const clock = new ManualClock(new Date('2026-01-01T00:00:00Z'));
    expect(clock.now().toISOString()).toBe('2026-01-01T00:00:00.000Z');
  });

  it('advances by the given number of milliseconds', () => {
    const clock = new ManualClock(new Date('2026-01-01T00:00:00Z'));
    clock.advance(60_000);
    expect(clock.now().toISOString()).toBe('2026-01-01T00:01:00.000Z');
  });

  it('can be set to an absolute time', () => {
    const clock = new ManualClock(new Date('2026-01-01T00:00:00Z'));
    clock.set(new Date('2030-06-15T12:00:00Z'));
    expect(clock.now().toISOString()).toBe('2030-06-15T12:00:00.000Z');
  });

  it('does not let the caller mutate its internal state via the Date passed to the constructor', () => {
    const initial = new Date('2026-01-01T00:00:00Z');
    const clock = new ManualClock(initial);
    initial.setFullYear(1999);
    expect(clock.now().toISOString()).toBe('2026-01-01T00:00:00.000Z');
  });

  it('does not let the caller mutate its internal state via the Date returned from now()', () => {
    const clock = new ManualClock(new Date('2026-01-01T00:00:00Z'));
    const first = clock.now();
    first.setFullYear(1999);
    expect(clock.now().toISOString()).toBe('2026-01-01T00:00:00.000Z');
  });
});
