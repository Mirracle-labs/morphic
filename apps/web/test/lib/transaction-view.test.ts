import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TX_GROUPS, fmtElapsed, fmtMoney, groupOf, paidRate, readTxFilters, statusCopy, summarize, txParams, type StatusTotal } from '../../src/lib/transaction-view.ts';

const row = (status: StatusTotal['status'], currency: string, count: number, amount: number, refunded = 0): StatusTotal => ({ status, currency, count, amount, refunded });
const rows = [row('paid', 'IDR', 5, 93_000, 3_000), row('paid', 'USD', 1, 250), row('expired', 'IDR', 12, 40_000), row('failed', 'IDR', 2, 8_000), row('pending', 'IDR', 1, 2_000), row('capturing', 'USD', 1, 100)];
const group = (key: string) => TX_GROUPS.find((g) => g.key === key)!;

test('every status of the schema has one group and copy', () => {
  const all = ['pending', 'capturing', 'paid', 'pending_paypal', 'failed', 'expired', 'refunded', 'needs_review', 'disputed'] as const;
  assert.equal(TX_GROUPS.flatMap((g) => [...g.statuses]).length, all.length);
  for (const s of all) assert.ok(groupOf(s) && statusCopy(s, true).hint && statusCopy(s, false).label);
});

test('summaries keep currencies apart, and paid is net of refunds', () => {
  assert.deepEqual(summarize(rows, group('paid')), { count: 6, money: 'Rp90.000 + $2.50' });
  assert.deepEqual(summarize(rows, group('pending')), { count: 2, money: 'Rp2.000 + $1.00' });
  assert.deepEqual(summarize(rows, group('review')), { count: 0, money: 'Rp0' });
  assert.equal(summarize(rows, null).count, 22);
});

test('paid rate only counts finished invoices', () => {
  assert.equal(paidRate(rows), 30);
  assert.equal(paidRate([row('pending', 'IDR', 3, 1)]), null);
});

test('filters fall back to defaults and leave defaults out of the URL', () => {
  const none = readTxFilters({ status: 'nope', period: 'x' });
  assert.deepEqual(txParams(none), { status: undefined, period: undefined, q: undefined });
  const f = readTxFilters({ status: ['expired', 'paid'], period: '7d', q: '  a@b.c ' });
  assert.deepEqual(txParams(f), { status: 'expired', period: '7d', q: 'a@b.c' });
});

test('money and elapsed time', () => {
  assert.equal(fmtMoney(2000, 'IDR'), 'Rp2.000');
  assert.equal(fmtMoney(199, 'USD'), '$1.99');
  assert.deepEqual([45_000, 120_000, 7_200_000].map((ms) => fmtElapsed(ms, false)), ['45 detik', '2 menit', '2 jam']);
});
