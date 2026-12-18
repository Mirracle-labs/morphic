import { test } from 'node:test';
import assert from 'node:assert/strict';
import { idleTimeoutMessage, warnStreamBroke } from '../../src/domain/stream-break';

test('idle message states the budget in seconds', () => {
  assert.match(idleTimeoutMessage(60_000), /no data for 60 seconds,/);
  assert.match(idleTimeoutMessage(1000), /no data for 1 second,/);
  assert.match(idleTimeoutMessage(200), /no data for 0\.2 seconds,/);
});

test('a break that is not a timeout is logged without an idle budget', () => {
  const calls: unknown[][] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => calls.push(args);
  try {
    warnStreamBroke({ requestId: 'r', model: 'm', provider: 'p', reason: 'disconnected', outputTokens: 3 });
  } finally {
    console.warn = original;
  }
  assert.deepEqual(calls, [
    ['[gateway] upstream stream broke', { requestId: 'r', model: 'm', provider: 'p', reason: 'disconnected', outputTokens: 3 }],
  ]);
});
