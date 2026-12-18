import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freezeRateWindow } from '../../src/test-helpers/rate-window';

test('freezing the rate window keeps the clock, and so the one-minute bucket, still', async (t) => {
  freezeRateWindow(t);
  const start = Date.now();
  const bucket = Math.floor(start / 60_000);
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(Date.now(), start);
  assert.equal(Math.floor(Date.now() / 60_000), bucket);
});
