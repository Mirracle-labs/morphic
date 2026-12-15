import type { TestContext } from 'node:test';

/**
 * The rate limiter counts in fixed one-minute windows. A test that sends a burst and then expects the
 * (n+1)th request to be refused fails whenever the minute happens to change halfway through. Freezing the
 * clock keeps the whole burst in one window; node:test restores it when the test ends.
 */
export function freezeRateWindow(t: TestContext): void {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
}
