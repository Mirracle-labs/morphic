import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  getIdrPerUsd,
  invalidateIdrPerUsdCache,
  parseIdrPerUsdSetting,
  setMoneyRateCacheTtlForTests,
  setMoneyRateLoaderForTests,
} from '../../src/lib/money.ts';

afterEach(() => {
  setMoneyRateLoaderForTests(null);
  setMoneyRateCacheTtlForTests(null);
  invalidateIdrPerUsdCache();
});

test('parseIdrPerUsdSetting accepts positive numbers/numeric strings and falls back otherwise', () => {
  assert.equal(parseIdrPerUsdSetting(18_899), 18_899);
  assert.equal(parseIdrPerUsdSetting('18899'), 18_899);
  assert.equal(parseIdrPerUsdSetting(undefined), 18_100);
  assert.equal(parseIdrPerUsdSetting(''), 18_100);
  assert.equal(parseIdrPerUsdSetting(0), 18_100);
  assert.equal(parseIdrPerUsdSetting('abc'), 18_100);
});

test('getIdrPerUsd caches a successful row read within the TTL', async () => {
  invalidateIdrPerUsdCache();
  let calls = 0;
  setMoneyRateLoaderForTests(async () => {
    calls += 1;
    return { value: 18_899 };
  });
  assert.equal(await getIdrPerUsd(), 18_899);
  assert.equal(await getIdrPerUsd(), 18_899);
  assert.equal(calls, 1);
});

test('getIdrPerUsd falls back to IDR_PER_USD when the row is missing', async () => {
  invalidateIdrPerUsdCache();
  setMoneyRateLoaderForTests(async () => undefined);
  assert.equal(await getIdrPerUsd(), 18_100);
});

test('getIdrPerUsd cold-start error logs once, falls back and backs off', async () => {
  invalidateIdrPerUsdCache();
  let calls = 0;
  let logs = 0;
  const originalError = console.error;
  console.error = () => {
    logs += 1;
  };
  setMoneyRateLoaderForTests(async () => {
    calls += 1;
    throw new Error('db down');
  });
  try {
    assert.equal(await getIdrPerUsd(), 18_100);
    assert.equal(await getIdrPerUsd(), 18_100);
    assert.equal(calls, 1, 'a failed cold read is not retried during the backoff');
    assert.equal(logs, 1, 'the cold-start fallback is logged once');
  } finally {
    console.error = originalError;
  }
});

test('getIdrPerUsd returns the stale cached value when an expired reload fails', async () => {
  invalidateIdrPerUsdCache();
  let calls = 0;
  setMoneyRateLoaderForTests(async () => {
    calls += 1;
    if (calls === 1) return { value: 18_899 };
    throw new Error('db down on reload');
  });
  assert.equal(await getIdrPerUsd(), 18_899);
  setMoneyRateCacheTtlForTests(0);
  assert.equal(await getIdrPerUsd(), 18_899);
  assert.equal(calls, 2);
});
