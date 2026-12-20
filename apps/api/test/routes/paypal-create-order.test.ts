import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addPaypalFeeCents,
  IDR_PER_USD,
  isPaypalEligiblePackage,
  PAYPAL_MIN_USD_CENTS,
  packageBaseUsdCents,
  packagePriceUsdCents,
} from '@morphic/shared/credits';
import { centsToPaypalAmount, createOrder, paypalAmountToCents } from '../../src/lib/payments/paypal.js';

test('P5-3: IDR-priced package conversion and PayPal fee pass-through', () => {
  assert.equal(IDR_PER_USD, 19_100, 'Fallback FX rate must be 19,100 IDR per USD');
  assert.equal(PAYPAL_MIN_USD_CENTS, 500, 'PayPal minimum must be 500 cents ($5.00)');

  // Rp 191,000 at 19,100/USD = $10.00 base; +5% + $0.35 = $10.90.
  assert.equal(packageBaseUsdCents(191_000, 'IDR', 19_100), 1000);
  assert.equal(addPaypalFeeCents(1000), 1090);
  const usdCents191k = packagePriceUsdCents(191_000, 'IDR', 19_100);
  assert.equal(usdCents191k, 1090);
  assert.equal(centsToPaypalAmount(usdCents191k), '10.90');

  // Rp 95,500 at 19,100/USD = $5.00 base (eligible); +5% + $0.35 = $5.64.
  assert.equal(isPaypalEligiblePackage(95_500, 'IDR', 19_100), true);
  assert.equal(packageBaseUsdCents(95_500, 'IDR', 19_100), 500);
  const usdCents95k = packagePriceUsdCents(95_500, 'IDR', 19_100);
  assert.equal(usdCents95k, 564);
  assert.equal(centsToPaypalAmount(usdCents95k), '5.64');

  // Rp 181,000 at 19,100/USD = 948 base cents; fee rounds up to 1,035 cents.
  assert.equal(packageBaseUsdCents(181_000, 'IDR', 19_100), 948);
  assert.equal(packagePriceUsdCents(181_000, 'IDR', 19_100), 1035);

  // Fallback when currency is null/undefined defaults to IDR conversion.
  assert.equal(packagePriceUsdCents(191_000, 'IDR'), 1090);
  assert.equal(packagePriceUsdCents(191_000, null, 19_100), 1090);
  assert.equal(packagePriceUsdCents(191_000, undefined, 19_100), 1090);
});

test('P5-3: USD package conversion follows the supplied rate (18,899)', () => {
  assert.equal(packageBaseUsdCents(181_000, 'IDR', 18_899), 958);
  assert.equal(addPaypalFeeCents(958), 1046);
  assert.equal(packagePriceUsdCents(181_000, 'IDR', 18_899), 1046);
});

test('P5-3: USD-priced package keeps base price and adds the PayPal fee pass-through', () => {
  assert.equal(packageBaseUsdCents(2500, 'USD'), 2500);
  assert.equal(addPaypalFeeCents(2500), 2669);
  const usdCents = packagePriceUsdCents(2500, 'USD');
  assert.equal(usdCents, 2669);
  assert.equal(centsToPaypalAmount(usdCents), '26.69');
  assert.equal(isPaypalEligiblePackage(440, 'USD'), true);
  assert.equal(isPaypalEligiblePackage(439, 'USD'), false);
});

test('P5-3: PayPal minimum eligibility and $5.00 floor', () => {
  // Saldo 22M (Rp 87.900 -> $4.60 base -> $5.22 with fee) meets the $5.00 total checkout minimum.
  assert.equal(isPaypalEligiblePackage(87_900, 'IDR', 19_100), true);
  assert.equal(isPaypalEligiblePackage(83_800, 'IDR', 19_100), false);
  assert.equal(isPaypalEligiblePackage(48_500, 'IDR', 19_100), false);
  assert.equal(isPaypalEligiblePackage(5_000, 'IDR', 19_100), false);
  assert.equal(isPaypalEligiblePackage(0, 'IDR', 19_100), false);
  assert.equal(isPaypalEligiblePackage(null, 'IDR', 19_100), false);

  // Very cheap package still returns the $5.00 component floor from packagePriceUsdCents.
  const usdCentsCheap = packagePriceUsdCents(5_000, 'IDR', 19_100);
  assert.equal(usdCentsCheap, 500, 'Component floor must be 500 cents ($5.00)');
  assert.equal(centsToPaypalAmount(usdCentsCheap), '5.00');
  assert.equal(packagePriceUsdCents(1_000, 'IDR', 19_100), 500);
});

test('P5-3: addPaypalFeeCents uses exact integer ceiling math', () => {
  assert.equal(addPaypalFeeCents(0), 37);
  assert.equal(addPaypalFeeCents(500), 564);
  assert.equal(addPaypalFeeCents(1000), 1090);
  assert.equal(addPaypalFeeCents(2500), 2669);
});

test('P5-3: createOrder rejects amounts below the $5.00 PayPal minimum before calling PayPal', async () => {
  for (const amount of ['4.99', '1.00']) {
    await assert.rejects(
      () =>
        createOrder({
          amount,
          currency: 'USD',
          paymentId: 'test-payment',
          idempotencyKey: 'test-idempotency',
        }),
      /below the \$5\.00 minimum/,
    );
  }
});

test('P5-3: centsToPaypalAmount and paypalAmountToCents are strictly reciprocal', () => {
  for (const cents of [100, 500, 1000, 2500, 9999]) {
    const formatted = centsToPaypalAmount(cents);
    const parsed = paypalAmountToCents(formatted);
    assert.equal(parsed, cents, `Mismatch for ${cents} cents (formatted: ${formatted})`);
  }
});
