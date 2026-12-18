import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  actualUsageCredits,
  clampCachedTokens,
  computeSettledCharge,
  passPricing,
  tokensToCredits,
} from '../src/credits.ts';

test('clampCachedTokens keeps cached tokens a non-negative integer no larger than prompt', () => {
  assert.equal(clampCachedTokens(100, -5), 0);
  assert.equal(clampCachedTokens(100, 25), 25);
  assert.equal(clampCachedTokens(100, 250), 100);
  assert.equal(clampCachedTokens(100, 12.9), 12);
  assert.equal(clampCachedTokens(0, 10), 0);
});

test('actualUsageCredits with cached = 0 exactly matches the old full-input charge', () => {
  const pricing = { inputCreditsPer1m: 1_000_001, outputCreditsPer1m: 777_777, cachedInputCreditsPer1m: 250_000 };
  assert.equal(
    actualUsageCredits(1000, 300, pricing, 0),
    tokensToCredits(1000, pricing.inputCreditsPer1m) + tokensToCredits(300, pricing.outputCreditsPer1m),
  );
});

test('a null cached rate falls back to the input rate and keeps one ceiling (exact old charge)', () => {
  // Two ceilings would add 1 here: ceil(1*1000001/1e6) + ceil(1*1000001/1e6) = 2 + 2 = 4,
  // while one ceiling over 2 tokens is ceil(2.000002) = 3.
  const pricing = { inputCreditsPer1m: 1_000_001, outputCreditsPer1m: 1_000_000 };
  const today = tokensToCredits(2, 1_000_001);
  assert.equal(actualUsageCredits(2, 0, pricing, 0), today);
  assert.equal(actualUsageCredits(2, 0, pricing, 1), today);
  assert.equal(actualUsageCredits(2, 0, { ...pricing, cachedInputCreditsPer1m: null }, 1), today);
});

test('an explicit cached rate equal to input also uses one ceiling, not two', () => {
  const pricing = {
    inputCreditsPer1m: 1_000_001,
    outputCreditsPer1m: 1_000_000,
    cachedInputCreditsPer1m: 1_000_001,
  };
  assert.equal(actualUsageCredits(2, 0, pricing, 1), tokensToCredits(2, 1_000_001));
});

test('cached tokens are billed at the cached rate and the uncached remainder at input rate', () => {
  const pricing = {
    inputCreditsPer1m: 1_000_000,
    outputCreditsPer1m: 2_000_000,
    cachedInputCreditsPer1m: 500_000,
  };
  assert.equal(
    actualUsageCredits(10, 4, pricing, 4),
    tokensToCredits(6, 1_000_000) + tokensToCredits(4, 500_000) + tokensToCredits(4, 2_000_000),
  );
});

test('actualUsageCredits clamps cached tokens to the prompt and ignores negative/fractional noise', () => {
  const pricing = {
    inputCreditsPer1m: 1_000_000,
    outputCreditsPer1m: 1_000_000,
    cachedInputCreditsPer1m: 500_000,
  };
  assert.equal(
    actualUsageCredits(10, 0, pricing, 25),
    tokensToCredits(10, 500_000),
    'cached > prompt clamps to the full prompt',
  );
  assert.equal(
    actualUsageCredits(10, 0, pricing, -3),
    tokensToCredits(10, 1_000_000),
    'negative cached falls back to full input',
  );
  assert.equal(
    actualUsageCredits(10, 0, pricing, 3.9),
    tokensToCredits(7, 1_000_000) + tokensToCredits(3, 500_000),
    'cached is truncated to an integer',
  );
});

test('passPricing bills cached input at the pass input rate (cached counts as input)', () => {
  const base = { inputCreditsPer1m: 4_000_000, outputCreditsPer1m: 8_000_000, cachedInputCreditsPer1m: 1_000_000 };
  const pass = passPricing(base);
  assert.equal(
    actualUsageCredits(1000, 1000, pass, 600),
    tokensToCredits(1000, 1_000_000) + tokensToCredits(1000, 2_000_000),
  );
});

test('negative, NaN, or Infinity cached rates fall back to input rate and one ceiling', () => {
  for (const badRate of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const pricing = { inputCreditsPer1m: 1_000_001, outputCreditsPer1m: 1_000_000, cachedInputCreditsPer1m: badRate };
    assert.equal(
      actualUsageCredits(2, 0, pricing, 1),
      tokensToCredits(2, 1_000_001),
      `invalid cached rate ${String(badRate)} falls back to input rate`,
    );
  }
});


test('computeSettledCharge applies cached math, clamps to estimate, and zeroes errors/unlimited passes', () => {
  const pricing = {
    inputCreditsPer1m: 1_000_000,
    outputCreditsPer1m: 1_000_000,
    cachedInputCreditsPer1m: 500_000,
  };
  const base = {
    promptTokens: 100,
    completionTokens: 50,
    cachedTokens: 80,
    pricing,
    status: 'success' as const,
    estimatedCredits: 1_000,
    unlimitedPass: false,
  };
  // 20 uncached + 80 cached at half + 50 output = 110.
  assert.equal(computeSettledCharge(base), 110);
  assert.equal(computeSettledCharge({ ...base, cachedTokens: 999 }), 100, 'cached clamps to prompt (all cached)');
  assert.equal(computeSettledCharge({ ...base, estimatedCredits: 60 }), 60, 'never charges more than reserved');
  assert.equal(computeSettledCharge({ ...base, status: 'partial' }), 110, 'partial is chargeable like success');
  assert.equal(computeSettledCharge({ ...base, status: 'error' }), 0);
  assert.equal(computeSettledCharge({ ...base, unlimitedPass: true }), 0);
  assert.equal(computeSettledCharge({ ...base, estimatedCredits: 0 }), 0);
});
