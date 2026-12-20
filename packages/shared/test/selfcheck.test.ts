import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateApiKey, hashApiKey, displayPrefix, KEY_PREFIX } from '../src/keys.ts';
import {
  estimateReservation,
  actualUsageCredits,
  reserveOutputCap,
  tokensToCredits,
  costCreditsPer1m,
  sellCreditsPer1m,
  multiplier,
  passPricing,
  packagePriceIdr,
  packageBaseUsdCents,
  addPaypalFeeCents,
  removePaypalFeeCents,
  isPaypalEligiblePackage,
  packagePriceUsdCents,
  BALANCE_CREDITS_PER_IDR,
  IDR_PER_1M_BASE_TOKENS,
  IDR_PER_USD,
  PAYPAL_MIN_USD_CENTS,
  UNLIMITED_MAX_OUTPUT_MULTIPLIER,
} from '../src/credits.ts';

test('api key generation and hashing', () => {
  const k = generateApiKey();
  assert.ok(k.raw.startsWith(KEY_PREFIX));
  assert.equal(k.hash, hashApiKey(k.raw));
  assert.equal(k.prefix, displayPrefix(k.raw));
  assert.notEqual(hashApiKey(k.raw), hashApiKey('mp-other'));
});

test('reserve output cap clamps to hard cap and context', () => {
  const base = {
    promptTokens: 100,
    modelContextLength: 32768,
    hardReserveCap: 16384,
    pricing: { inputCreditsPer1m: 100, outputCreditsPer1m: 200 },
  };
  assert.equal(reserveOutputCap({ ...base, requestedMaxTokens: 999_999 }), 16384);
  assert.equal(reserveOutputCap({ ...base, requestedMaxTokens: null }), 16384);
  assert.equal(reserveOutputCap({ ...base, requestedMaxTokens: 500 }), 500);
  assert.equal(
    reserveOutputCap({ ...base, modelContextLength: 1000, requestedMaxTokens: null }),
    1000,
  );
});

test('reservation estimate is ceiling, actual usage <= estimate', () => {
  const input = {
    promptTokens: 1000,
    requestedMaxTokens: 2000,
    modelContextLength: 32768,
    hardReserveCap: 16384,
    pricing: { inputCreditsPer1m: 100, outputCreditsPer1m: 200 },
  };
  const est = estimateReservation(input);
  assert.equal(est, tokensToCredits(1000, 100) + tokensToCredits(2000, 200));
  const actual = actualUsageCredits(1000, 500, input.pricing);
  assert.ok(actual <= est);
});

test('credits round up, never negative', () => {
  assert.equal(tokensToCredits(1, 100), 1);
  assert.equal(tokensToCredits(0, 100), 0);
});

test('sendEmail without RESEND_API_KEY logs in dev and throws in production', async () => {
  const { sendEmail } = await import('../src/email.ts');
  const prevKey = process.env.RESEND_API_KEY;
  const prevEnv = process.env.NODE_ENV;
  delete process.env.RESEND_API_KEY;
  const msg = { to: 'a@b.c', subject: 's', html: '<p>x</p>', text: 'x' };
  try {
    process.env.NODE_ENV = 'development';
    await sendEmail(msg);
    process.env.NODE_ENV = 'production';
    await assert.rejects(sendEmail(msg), /RESEND_API_KEY/);
  } finally {
    process.env.NODE_ENV = prevEnv;
    if (prevKey) process.env.RESEND_API_KEY = prevKey;
  }
});

test('tokenomics: 1x = Rp 4.000/1M, markup 30%, sub-1x allowed with >= 1 floor', () => {
  assert.equal(IDR_PER_USD, 19_100);
  assert.equal(UNLIMITED_MAX_OUTPUT_MULTIPLIER, 8);
  assert.equal(PAYPAL_MIN_USD_CENTS, 500);
  // 10M tokens at 1x cost exactly Rp 40.000.
  assert.equal(10 * IDR_PER_1M_BASE_TOKENS, 40_000);
  // Claude Sonnet output $10/1M at Rp 19.100/USD = Rp 191.000 = 47.75x at cost, 62.075x sold.
  assert.equal(multiplier(costCreditsPer1m(10)), 47.75);
  assert.equal(multiplier(sellCreditsPer1m(costCreditsPer1m(10))), 62.075);
  // Free upstream stays >= 1 credit/1M (never 0 / Infinity), while budget models can sit below 1x.
  assert.equal(sellCreditsPer1m(costCreditsPer1m(0)), 1);
  assert.equal(sellCreditsPer1m(150_000), 195_000);
  assert.equal(multiplier(sellCreditsPer1m(150_000)), 0.195);
  // $0.01/1M ultra-budget model (e.g. Gonka) stays above the 0.01x (10,000) UI threshold.
  assert.equal(costCreditsPer1m(0.01, 19_100), 47_750);
  assert.equal(sellCreditsPer1m(47_750), 62_075);
  assert.equal(multiplier(62_075), 0.062075);
  // Non-finite or negative inputs throw RangeError instead of propagating NaN/Infinity.
  for (const bad of [NaN, Infinity, -Infinity, -1]) {
    assert.throws(() => sellCreditsPer1m(bad), RangeError);
    assert.throws(() => costCreditsPer1m(bad), RangeError);
  }
  for (const badFx of [0, -1, NaN, Infinity, -Infinity]) {
    assert.throws(() => costCreditsPer1m(1, badFx), RangeError);
  }
  // 1,000 output tokens on that $10/1M model burn 62,075 credits.
  assert.equal(tokensToCredits(1_000, sellCreditsPer1m(costCreditsPer1m(10))), 62_075);
  // Balance is slightly dearer than packs: Rp 4.000 of balance buys 976k, not 1M.
  assert.equal(4_000 * BALANCE_CREDITS_PER_IDR, 976_000);
});

test('price helpers use the supplied IDR/USD rate, PayPal fee pass-through, and $5.00 floor', () => {
  // 18,899 IDR/USD: $10/1M input becomes 47.2475x cost credits, and $10 becomes Rp 188,990.
  assert.equal(multiplier(costCreditsPer1m(10, 18_899)), 47.2475);
  assert.equal(packagePriceIdr(1_000, 'USD', 18_899), 188_990);
  assert.equal(packageBaseUsdCents(188_990, 'IDR', 18_899), 1_000);
  assert.equal(addPaypalFeeCents(1_000), 1_090);
  assert.equal(addPaypalFeeCents(500), 564);
  assert.equal(packagePriceUsdCents(188_990, 'IDR', 18_899), 1_090);
  // Omitting the rate keeps the fallback default (19,100).
  assert.equal(multiplier(costCreditsPer1m(10)), 47.75);
  assert.equal(packagePriceIdr(1_000, 'USD'), 191_000);
  assert.equal(packageBaseUsdCents(191_000, 'IDR'), 1_000);
  assert.equal(packagePriceUsdCents(191_000, 'IDR'), 1_090);
  // USD packages also get fee pass-through and the $5.00 checkout floor.
  assert.equal(packagePriceUsdCents(500, 'USD'), 564);
  assert.equal(packagePriceUsdCents(100, 'USD'), 500);
  // Eligibility uses the fee-inclusive PayPal checkout price >= $5.00 (Saldo 22M Rp87.900 -> $5.22 is eligible).
  assert.equal(isPaypalEligiblePackage(439, 'USD'), false);
  assert.equal(isPaypalEligiblePackage(440, 'USD'), true);
  assert.equal(isPaypalEligiblePackage(83_800, 'IDR', 19_100), false);
  assert.equal(isPaypalEligiblePackage(87_900, 'IDR', 19_100), true);
  assert.equal(isPaypalEligiblePackage(0, 'IDR', 19_100), false);
});

test('removePaypalFeeCents exactly inverts addPaypalFeeCents so reports can drop the pass-through', () => {
  assert.equal(removePaypalFeeCents(1_090), 1_000);
  assert.equal(removePaypalFeeCents(564), 500);
  assert.equal(removePaypalFeeCents(0), 0);
  assert.equal(removePaypalFeeCents(10), 0, 'never negative below the fixed fee');
  for (let base = 0; base <= 200_000; base++) {
    assert.equal(removePaypalFeeCents(addPaypalFeeCents(base)), base, `round trip failed at ${base}`);
  }
});

test('unlimited passes meter input-equivalent tokens', () => {
  // Equal prices (DeepSeek Local): raw tokens, unchanged.
  assert.deepEqual(passPricing({ inputCreditsPer1m: 1_000_000, outputCreditsPer1m: 1_000_000 }), { inputCreditsPer1m: 1_000_000, outputCreditsPer1m: 1_000_000 });
  // GLM 5.3 Flash sells 8.84x in / 31.2x out: one output token uses ~3.53 tokens of the cap.
  const glm = passPricing({ inputCreditsPer1m: 8_840_000, outputCreditsPer1m: 31_200_000 });
  assert.equal(glm.inputCreditsPer1m, 1_000_000);
  assert.equal(glm.outputCreditsPer1m, 3_529_412);
  // Output cheaper than input never discounts the cap below raw tokens.
  assert.equal(passPricing({ inputCreditsPer1m: 4_000_000, outputCreditsPer1m: 2_000_000 }).outputCreditsPer1m, 1_000_000);
});
