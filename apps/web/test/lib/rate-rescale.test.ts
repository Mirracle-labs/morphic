import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  IDR_PER_USD_MAX,
  IDR_PER_USD_MIN,
  isSameRateUpdate,
  parseIdrPerUsdInput,
  parseStoredRate,
  rescaleCost,
  rescaleStoredCosts,
} from '../../src/lib/rate-rescale.ts';

test('parseIdrPerUsdInput accepts whole numbers inside the 10,000-30,000 range only', () => {
  assert.equal(parseIdrPerUsdInput('18100'), 18_100);
  assert.equal(parseIdrPerUsdInput(' 18899 '), 18_899);
  assert.equal(parseIdrPerUsdInput('18899.5'), null);
  assert.equal(parseIdrPerUsdInput('1.8899e4'), 18_899);
  assert.equal(parseIdrPerUsdInput(String(IDR_PER_USD_MIN)), IDR_PER_USD_MIN);
  assert.equal(parseIdrPerUsdInput(String(IDR_PER_USD_MAX)), IDR_PER_USD_MAX);
  assert.equal(parseIdrPerUsdInput(''), null);
  assert.equal(parseIdrPerUsdInput('abc'), null);
  assert.equal(parseIdrPerUsdInput('9999'), null);
  assert.equal(parseIdrPerUsdInput('30001'), null);
  assert.equal(parseIdrPerUsdInput('Infinity'), null);
});

test('rescaleCost rounds up by new/old and keeps null and same-rate values intact', () => {
  assert.equal(rescaleCost(100, 18_899, 18_100), 105);
  assert.equal(rescaleCost(18_100, 18_899, 18_100), 18_899);
  assert.equal(rescaleCost(10, 20_000, 10_000), 20);
  assert.equal(rescaleCost(0, 18_899, 18_100), 0);
  assert.equal(rescaleCost(null, 18_899, 18_100), null);
  assert.equal(rescaleCost(87_062_000, 18_100, 18_100), 87_062_000);
  assert.equal(rescaleCost(100, 18_899.5, 18_899.5), 100);
  assert.throws(() => rescaleCost(100, 0, 18_100), /newIdrPerUsd/);
  assert.throws(() => rescaleCost(100, 18_899, 0), /costFxRate/);
});

test('isSameRateUpdate treats saving the same value twice as a no-op', () => {
  assert.equal(isSameRateUpdate(18_899, 18_899, 18_899), true);
  assert.equal(isSameRateUpdate(18_100, 18_100, 18_899), false);
  assert.equal(isSameRateUpdate(18_899, 18_100, 18_899), false);
});

test('parseStoredRate reads jsonb numbers/strings and falls back when missing', () => {
  assert.equal(parseStoredRate(18_899, 18_100), 18_899);
  assert.equal(parseStoredRate('18899', 18_100), 18_899);
  assert.equal(parseStoredRate(undefined, 18_100), 18_100);
  assert.equal(parseStoredRate('', 18_100), 18_100);
  assert.equal(parseStoredRate(-1, 18_100), 18_100);
});

test('rescaleStoredCosts includes the cached input cost column and leaves nulls null', () => {
  assert.deepEqual(rescaleStoredCosts({ input: 100, output: null, cached: 50 }, 18_899, 18_100), {
    input: 105,
    output: null,
    cached: 53,
    changedFields: 2,
  });
  assert.deepEqual(rescaleStoredCosts({ input: null, output: null, cached: null }, 18_899, 18_100), {
    input: null,
    output: null,
    cached: null,
    changedFields: 0,
  });
});
