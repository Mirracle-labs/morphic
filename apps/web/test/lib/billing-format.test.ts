import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPricingMatrix, fmtBalance, fmtListPrice, fmtMultiplier, fmtPrice, packageFeatures, packageHeadline, priceParts, type BillingPackage } from '../../src/lib/billing-format.ts';

test('fmtMultiplier keeps sub-0.1x prices visible instead of rounding them to 0x', () => {
  assert.equal(fmtMultiplier(100, true), '0.0001x');
  assert.equal(fmtMultiplier(1_300_000, true), '1.3x');
  assert.equal(fmtMultiplier(15_600_000, true), '16x');
  assert.equal(fmtMultiplier(5_200_000), '5,2x');
  assert.equal(fmtMultiplier(0, true), '0x');
});

test('fmtBalance shows credits as the money they were bought with', () => {
  assert.equal(fmtBalance(40_000_000, false, 18_100), 'Rp20.000');
  assert.equal(fmtBalance(1_999, false, 18_100), 'Rp0');
  assert.equal(fmtBalance(36_200_000, true, 18_100), '$1.00');
  assert.equal(fmtBalance(40_000_000, true, 18_899), '$1.06');
});

test('USD package prices follow the supplied IDR/USD rate so checkout matches the API', () => {
  const tokenPack = pkg({ priceCents: 181_000 });
  assert.equal(fmtPrice(tokenPack, true, 18_100), '$10.00');
  assert.equal(fmtPrice(tokenPack, true, 18_899), '$9.58');
  const usdPrice = priceParts(tokenPack, true, 18_899);
  assert.equal(usdPrice.value, 9.58);
  assert.equal(usdPrice.format(usdPrice.value), '$9.58');
});

const limits = { maxKeys: 5, rpmPerKey: 120, concurrentPerKey: 5 };
const pkg = (over: Partial<BillingPackage>): BillingPackage => ({
  id: 'p', name: 'p', kind: 'balance', creditAllowance: 20_000_000, durationHours: null, priceCents: 10_000, currency: 'IDR', ...over,
});
const balance = pkg({ id: 'bal', kind: 'balance', creditAllowance: 20_000_000, priceCents: 10_000 });
const tokens = pkg({ id: 'tok', kind: 'tokens', creditAllowance: 10_000_000, durationHours: 720, priceCents: 4_000 });
const pass = pkg({ id: 'pass', kind: 'unlimited', creditAllowance: 50_000_000, durationHours: 24, priceCents: 25_000, modelDisplayName: 'DeepSeek V4' });

test('packageHeadline: money for balance, tokens for a pack, a duration for a pass', () => {
  assert.deepEqual(packageHeadline(balance, false, 18_100), { amount: 'Rp10.000', unit: 'saldo' });
  assert.deepEqual(packageHeadline(tokens, true, 18_100), { amount: '10M', unit: 'tokens' });
  assert.deepEqual(packageHeadline(pass, true, 18_100), { amount: '1 day', unit: 'up to 50M tokens a day' });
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
  const tokenPack = pkg({ priceCents: 4_000 });
  const idr = priceParts(tokenPack, false, 18_100);
  assert.equal(idr.value, 4_000);
  assert.equal(idr.format(idr.value), 'Rp4.000');
  assert.equal(idr.format(1_234.6), 'Rp1.235'); // mid-animation values round, never show fractions
  const usd = priceParts(tokenPack, true, 18_100);
  assert.equal(usd.format(usd.value), fmtPrice(tokenPack, true, 18_100));
  assert.match(usd.format(usd.value), /^[$]\d+[.]\d{2}$/);
});

test('buildPricingMatrix: one column per kind on sale, cheapest package of each', () => {
  const dearToken = pkg({ id: 'tok2', kind: 'tokens', creditAllowance: 100_000_000, durationHours: 720, priceCents: 30_000 });
  const m = buildPricingMatrix([dearToken, pass, tokens, balance], false, limits, 18_100);
  assert.deepEqual(m.columns.map((c) => [c.kind, c.packageId]), [['balance', 'bal'], ['tokens', 'tok'], ['unlimited', 'pass']]);
  for (const group of m.groups) for (const row of group.rows) assert.equal(row.cells.length, m.columns.length, row.name);
});

test('buildPricingMatrix: omits kinds that are not for sale and states the shared limits once per column', () => {
  const m = buildPricingMatrix([tokens], true, limits, 18_100);
  assert.deepEqual(m.columns.map((c) => c.kind), ['tokens']);
  const shared = m.groups[1]!.rows;
  assert.deepEqual(shared.find((r) => r.name === 'API keys per account')!.cells, ['5']);
  assert.deepEqual(shared.find((r) => r.name === 'Rate limit per key')!.cells, ['120 RPM']);
  assert.deepEqual(m.groups[0]!.rows.find((r) => r.name === 'Valid for')!.cells, ['30 days']);
});

test('fmtListPrice strikes the base-rate price only when the package is cheaper', () => {
  const promo = { kind: 'tokens' as const, creditAllowance: 10_000_000, priceCents: 2_000, currency: 'IDR' };
  assert.equal(fmtListPrice(promo, false, 18_100), 'Rp4.000');
  assert.equal(fmtListPrice({ ...promo, priceCents: 4_000 }, false, 18_100), null);
  // Both Rp4.000 and Rp2.000 sit on the $1.00 PayPal floor: nothing to strike.
  assert.equal(fmtListPrice(promo, true, 18_100), null);
  assert.equal(fmtListPrice({ kind: 'balance', creditAllowance: 8_000_000, priceCents: 2_000, currency: 'IDR' }, false, 18_100), 'Rp4.000');
  assert.equal(fmtListPrice({ kind: 'unlimited', creditAllowance: 20_000_000, priceCents: 5_000, currency: 'IDR' }, false, 18_100), null);
});
