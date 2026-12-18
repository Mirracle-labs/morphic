import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkEdgeRateLimit, type RateLimitScope } from '../../src/lib/edge-rate-limit.ts';

const NOW = 1_800_000_000_000;

function hit(scope: RateLimitScope, ip: string, times: number, max: number, now = NOW): boolean[] {
  return Array.from({ length: times }, () => checkEdgeRateLimit(scope, ip, max, 60, now));
}

test('page requests do not use up the API allowance', () => {
  assert.ok(hit('page', 'ip-a', 100, 180).every(Boolean));
  assert.ok(hit('api', 'ip-a', 60, 60).every(Boolean));
});

test('the 61st API request in a minute is refused', () => {
  assert.ok(hit('api', 'ip-b', 60, 60).every(Boolean));
  assert.deepEqual(hit('api', 'ip-b', 1, 60), [false]);
});

test('the 181st page request in a minute is refused', () => {
  assert.ok(hit('page', 'ip-c', 180, 180).every(Boolean));
  assert.deepEqual(hit('page', 'ip-c', 1, 180), [false]);
});

test('each IP has its own count', () => {
  hit('api', 'ip-d', 61, 60);
  assert.deepEqual(hit('api', 'ip-e', 1, 60), [true]);
});

test('the allowance returns in the next minute', () => {
  hit('api', 'ip-f', 61, 60);
  assert.deepEqual(hit('api', 'ip-f', 1, 60, NOW + 60_000), [true]);
});
