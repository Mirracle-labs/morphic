import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tierCreditsPer1m, BALANCE_CREDITS_PER_IDR } from './credits.ts';

test('tierCreditsPer1m: Rp per 1M × BALANCE_CREDITS_PER_IDR', () => {
  assert.equal(BALANCE_CREDITS_PER_IDR, 2_000);
  assert.deepEqual(tierCreditsPer1m('frontier'), { inputCreditsPer1m: 87_062_000, outputCreditsPer1m: 447_070_000 });
  assert.deepEqual(tierCreditsPer1m('thinking'), { inputCreditsPer1m: 42_354_000, outputCreditsPer1m: 164_710_000 });
  assert.deepEqual(tierCreditsPer1m('flash'), { inputCreditsPer1m: 20_708_000, outputCreditsPer1m: 62_120_000 });
});
