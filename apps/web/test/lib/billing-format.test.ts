import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPricingMatrix,
  fmtBalance,
  fmtDuration,
  fmtListPrice,
  fmtMultiplier,
  fmtPrice,
  packageFeatures,
  packageHeadline,
  priceParts,
  resolveCheckoutQuote,
  type BillingPackage,
} from '../../src/lib/billing-format.ts';

test('fmtMultiplier keeps sub-0.1x prices visible instead of rounding them to 0x', () => {
  assert.equal(fmtMultiplier(100, true), '0.0001x');
  assert.equal(fmtMultiplier(200_000, true), '0.2x');
  assert.equal(fmtMultiplier(1_300_000, true), '1.3x');
  assert.equal(fmtMultiplier(15_600_000, true), '16x');
  assert.equal(fmtMultiplier(5_200_000), '5,2x');
  assert.equal(fmtMultiplier(0, true), '0x');
});

test('fmtDuration formats 888 hours as 30 days + 7 bonus days', () => {
  assert.equal(fmtDuration(888, false), '30 hari + bonus 7 hari');
  assert.equal(fmtDuration(888, true), '30 days + 7 bonus days');
  assert.equal(fmtDuration(720, false), '30 hari');
  assert.equal(fmtDuration(720, true), '30 days');
  assert.equal(fmtDuration(24, true), '1 day');
  assert.equal(fmtDuration(12, false), '12 jam');
});

test('fmtBalance shows credits as the money they were bought with', () => {
  // At BALANCE_CREDITS_PER_IDR = 244: 20,000 * 244 = 4,880,000 credits.
  assert.equal(fmtBalance(4_880_000, false, 19_100), 'Rp20.000');
  assert.equal(fmtBalance(243, false, 19_100), 'Rp0');
  assert.equal(fmtBalance(19_100 * 244, true, 19_100), '$1.00');
  assert.equal(fmtBalance(4_880_000, true, 18_899), '$1.06');
});

test('USD package prices apply PayPal fee pass-through and $5.00 floor', () => {
  const tokenPack = pkg({ priceCents: 191_000 }); // $10.00 base -> $10.90 w/ fee
  assert.equal(fmtPrice(tokenPack, true, 19_100), '$10.90');
  assert.equal(fmtPrice(tokenPack, true, 18_899), '$11.02'); // round(191000/18899*100)=1011 -> ceil(104600/95)=1102
  const usdPrice = priceParts(tokenPack, true, 18_899);
  assert.equal(usdPrice.value, 11.02);
  assert.equal(usdPrice.format(usdPrice.value), '$11.02');
  // Below $5.00 clamps to $5.00
  assert.equal(fmtPrice(pkg({ priceCents: 40_000 }), true, 19_100), '$5.00');
});

test('resolveCheckoutQuote does not double-fee resumed PayPal invoices', () => {
  const p = {
    kind: 'tokens' as const,
    creditAllowance: 100_000_000, // list Rp 400.000 (~$20.94 base -> $22.42 w/ fee)
    priceCents: 200_000,
    currency: 'IDR',
  };
  // Stored fee-inclusive PayPal invoice of $11.39 (1139 cents).
  const resumed = resolveCheckoutQuote({
    pkg: p,
    existingPayment: { provider: 'paypal', amountCents: 1_139, currency: 'USD' },
    isOpenInvoice: true,
    idrPerUsd: 19_100,
  });
  assert.equal(resumed.isResumedPaypalAmount, true);
  assert.equal(resumed.usdCents, 1_139);
  assert.equal(resumed.usdPrice, '11.39');
  assert.equal(resumed.listPriceUsd, '$22.42');

  // When not an open invoice (idle/error), quote today's package price with fee once.
  const fresh = resolveCheckoutQuote({
    pkg: p,
    existingPayment: { provider: 'paypal', amountCents: 1_139, currency: 'USD' },
    isOpenInvoice: false,
    idrPerUsd: 19_100,
  });
  assert.equal(fresh.isResumedPaypalAmount, false);
  // round(200000/19100*100) = 1047 -> ceil((1047+35)*100/95) = 1139
  assert.equal(fresh.usdCents, 1_139);
  assert.equal(fresh.usdPrice, '11.39');
});

const limits = { maxKeys: 5, rpmPerKey: 120, concurrentPerKey: 5 };
const pkg = (over: Partial<BillingPackage>): BillingPackage => ({
  id: 'p', name: 'p', kind: 'balance', creditAllowance: 10_000 * 244, durationHours: null, priceCents: 10_000, currency: 'IDR', ...over,
});
const balance = pkg({ id: 'bal', kind: 'balance', creditAllowance: 10_000 * 244, priceCents: 10_000 });
const tokens = pkg({ id: 'tok', kind: 'tokens', creditAllowance: 10_000_000, durationHours: 720, priceCents: 40_000 });
const pass = pkg({ id: 'pass', kind: 'unlimited', creditAllowance: 50_000_000, durationHours: 24, priceCents: 25_000, modelDisplayName: 'DeepSeek V4' });

test('packageHeadline: money for balance, tokens for a pack, a duration for a pass', () => {
  assert.deepEqual(packageHeadline(balance, false, 19_100), { amount: 'Rp10.000', unit: 'saldo' });
  assert.deepEqual(packageHeadline(tokens, true, 19_100), { amount: '10M', unit: 'tokens' });
  assert.deepEqual(packageHeadline(pass, true, 19_100), { amount: '1 day', unit: 'up to 50M tokens a day' });
});

test('packageFeatures: ends with the real per-account limits, never invented ones', () => {
  for (const p of [balance, tokens, pass]) {
    const features = packageFeatures(p, true, limits);
    assert.deepEqual(features.slice(-2), ['5 API keys per account', '120 requests/min, 5 at once, per key']);
  }
  assert.ok(packageFeatures(pass, false, limits).includes('Khusus DeepSeek V4'));
  assert.ok(packageFeatures(tokens, true, limits).includes('Valid 30 days'));
  assert.ok(packageFeatures(balance, true, limits).includes('Never expires'));
});

test('priceParts: a number that formats back to the displayed price in both currencies', () => {
  const tokenPack = pkg({ priceCents: 191_000 });
  const idr = priceParts(tokenPack, false, 19_100);
  assert.equal(idr.value, 191_000);
  assert.equal(idr.format(idr.value), 'Rp191.000');
  assert.equal(idr.format(1_234.6), 'Rp1.235'); // mid-animation values round, never show fractions
  const usd = priceParts(tokenPack, true, 19_100);
  assert.equal(usd.format(usd.value), fmtPrice(tokenPack, true, 19_100));
  assert.match(usd.format(usd.value), /^[$]\d+[.]\d{2}$/);
});

test('buildPricingMatrix: one column per kind on sale, cheapest package of each', () => {
  const dearToken = pkg({ id: 'tok2', kind: 'tokens', creditAllowance: 100_000_000, durationHours: 720, priceCents: 300_000 });
  const m = buildPricingMatrix([dearToken, pass, tokens, balance], false, limits, 19_100);
  assert.deepEqual(m.columns.map((c) => [c.kind, c.packageId]), [['balance', 'bal'], ['tokens', 'tok'], ['unlimited', 'pass']]);
  for (const group of m.groups) for (const row of group.rows) assert.equal(row.cells.length, m.columns.length, row.name);
});

test('buildPricingMatrix: omits kinds that are not for sale and states the shared limits once per column', () => {
  const m = buildPricingMatrix([tokens], true, limits, 19_100);
  assert.deepEqual(m.columns.map((c) => c.kind), ['tokens']);
  const shared = m.groups[1]!.rows;
  assert.deepEqual(shared.find((r) => r.name === 'API keys per account')!.cells, ['5']);
  assert.deepEqual(shared.find((r) => r.name === 'Rate limit per key')!.cells, ['120 RPM']);
  assert.deepEqual(m.groups[0]!.rows.find((r) => r.name === 'Valid for')!.cells, ['30 days']);
});

test('fmtListPrice strikes the base-rate price only when the package is cheaper and PayPal-eligible', () => {
  const promo = { kind: 'tokens' as const, creditAllowance: 10_000_000, priceCents: 20_000, currency: 'IDR' };
  // 10M tokens at Rp 4.000/1M = Rp 40.000 list vs Rp 20.000 sale.
  assert.equal(fmtListPrice(promo, false, 19_100), 'Rp40.000');
  assert.equal(fmtListPrice({ ...promo, priceCents: 40_000 }, false, 19_100), null);
  // Below PayPal's $5.00 minimum: USD list price is hidden (QRIS only).
  assert.equal(fmtListPrice(promo, true, 19_100), null);
  // Eligible promo in USD shows fee-inclusive strike price.
  const bigPromo = { kind: 'tokens' as const, creditAllowance: 100_000_000, priceCents: 200_000, currency: 'IDR' };
  assert.equal(fmtListPrice(bigPromo, true, 19_100), '$22.42');
  assert.equal(fmtListPrice({ kind: 'balance', creditAllowance: 4_000 * 244, priceCents: 2_000, currency: 'IDR' }, false, 19_100), 'Rp4.000');
  assert.equal(fmtListPrice({ kind: 'unlimited', creditAllowance: 20_000_000, priceCents: 5_000, currency: 'IDR' }, false, 19_100), null);
});

test('buildPricingMatrix shows QRIS IDR instead of $5.00 floor for PayPal-ineligible packages in English', () => {
  const limits = { maxKeys: 5, rpmPerKey: 120, concurrentPerKey: 5 };
  const matrix = buildPricingMatrix(
    [
      { id: 't5', name: 'Token Pack 5M', kind: 'tokens', creditAllowance: 5_000_000, durationHours: 888, priceCents: 19_900, currency: 'IDR' },
      { id: 'b22', name: 'Saldo 22M', kind: 'balance', creditAllowance: 22_000_000, durationHours: null, priceCents: 87_900, currency: 'IDR' },
    ],
    true,
    limits,
    19_100,
  );
  assert.equal(matrix.columns.find((c) => c.kind === 'tokens')?.price, 'Rp19.900 (QRIS)');
  assert.equal(matrix.columns.find((c) => c.kind === 'balance')?.price, '$5.22');
});
