import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  getIdrPerUsd,
  invalidateAppSettingsCacheForTests,
  parseIdrPerUsdSetting,
  setAppSettingsLoaderForTests,
} from '../../src/lib/app-settings';

afterEach(() => {
  setAppSettingsLoaderForTests(null);
  invalidateAppSettingsCacheForTests();
});

test('parseIdrPerUsdSetting accepts positive numbers/numeric strings and falls back otherwise', () => {
  assert.equal(parseIdrPerUsdSetting(18_899), 18_899);
  assert.equal(parseIdrPerUsdSetting('18899'), 18_899);
  assert.equal(parseIdrPerUsdSetting(undefined), 19_100);
  assert.equal(parseIdrPerUsdSetting(''), 19_100);
  assert.equal(parseIdrPerUsdSetting(null), 19_100);
  assert.equal(parseIdrPerUsdSetting(0), 19_100);
  assert.equal(parseIdrPerUsdSetting(-5), 19_100);
  assert.equal(parseIdrPerUsdSetting('abc'), 19_100);
});

test('getIdrPerUsd caches a successful row read within the TTL', async () => {
  invalidateAppSettingsCacheForTests();
  let calls = 0;
  setAppSettingsLoaderForTests(async () => {
    calls += 1;
    return { value: 18_899 };
  });
  assert.equal(await getIdrPerUsd(), 18_899);
  assert.equal(await getIdrPerUsd(), 18_899);
  assert.equal(calls, 1);
});

test('getIdrPerUsd falls back to IDR_PER_USD when the row is missing', async () => {
  invalidateAppSettingsCacheForTests();
  setAppSettingsLoaderForTests(async () => undefined);
  assert.equal(await getIdrPerUsd(), 19_100);
});

test('getIdrPerUsd cold-start error logs once, falls back and backs off', async () => {
  invalidateAppSettingsCacheForTests();
  let calls = 0;
  let logs = 0;
  const originalError = console.error;
  console.error = () => {
    logs += 1;
  };
  setAppSettingsLoaderForTests(async () => {
    calls += 1;
    throw new Error('db down');
  });
  try {
    assert.equal(await getIdrPerUsd(), 19_100);
    assert.equal(await getIdrPerUsd(), 19_100);
    assert.equal(calls, 1, 'a failed cold read is not retried during the backoff');
    assert.equal(logs, 1, 'the cold-start fallback is logged once');
  } finally {
    console.error = originalError;
  }
});

test('getIdrPerUsd returns the stale cached value when an expired reload fails', async () => {
  invalidateAppSettingsCacheForTests();
  const previousTtl = process.env.ROUTER_CACHE_TTL_MS;
  process.env.ROUTER_CACHE_TTL_MS = '30000';
  let calls = 0;
  setAppSettingsLoaderForTests(async () => {
    calls += 1;
    if (calls === 1) return { value: 18_899 };
    throw new Error('db down on reload');
  });
  try {
    assert.equal(await getIdrPerUsd(), 18_899);
    process.env.ROUTER_CACHE_TTL_MS = '0';
    assert.equal(await getIdrPerUsd(), 18_899);
    assert.equal(calls, 2);
  } finally {
    if (previousTtl === undefined) delete process.env.ROUTER_CACHE_TTL_MS;
    else process.env.ROUTER_CACHE_TTL_MS = previousTtl;
  }
});
