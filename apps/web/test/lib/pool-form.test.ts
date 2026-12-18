import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isPgForeignKeyViolation,
  parseOptionalPgInt4Input,
  parsePoolForm,
  poolDeleteMemberRefusalMessage,
  poolSlugConflictsWithModel,
} from '../../src/lib/pool-form.ts';

const form = (o: Record<string, string>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(o)) fd.set(k, v);
  return fd;
};

const base: Record<string, string> = {
  slug: 'fast-chat',
  displayName: 'Fast chat',
  description: 'Fast models',
  descriptionId: 'Model cepat',
  inputCreditsPer1m: '1000',
  outputCreditsPer1m: '2000',
  marginFloorBps: '15',
  floorEnabled: 'on',
  status: 'active',
  sortOrder: '2',
  maxAttempts: '4',
  stickyTtlSeconds: '1800',
  shareWindowMinutes: '60',
  shareMinSample: '20',
};

test('parsePoolForm validates and converts create values, including floor percent to bps', () => {
  const r = parsePoolForm(form(base), true, { requireSlug: true });
  assert.ok('values' in r);
  assert.deepEqual(r.values, {
    slug: 'fast-chat',
    displayName: 'Fast chat',
    description: 'Fast models',
    descriptionId: 'Model cepat',
    inputCreditsPer1m: 1000,
    outputCreditsPer1m: 2000,
    cachedInputCreditsPer1m: null,
    marginFloorBps: 1500,
    floorEnabled: true,
    status: 'active',
    sortOrder: 2,
    maxAttempts: 4,
    stickyTtlSeconds: 1800,
    shareWindowMinutes: 60,
    shareMinSample: 20,
  });
});

test('parsePoolForm parses optional cached input credits and null when empty', () => {
  const set = parsePoolForm(form({ ...base, cachedInputCreditsPer1m: '800' }), true, { requireSlug: true });
  assert.ok('values' in set);
  assert.equal(set.values.cachedInputCreditsPer1m, 800);
  const empty = parsePoolForm(form({ ...base, cachedInputCreditsPer1m: '' }), true, { requireSlug: true });
  assert.ok('values' in empty);
  assert.equal(empty.values.cachedInputCreditsPer1m, null);
});

test('parsePoolForm summary: update ignores slug, supports decimals in floor and bool unchecked', () => {
  const r = parsePoolForm(
    form({ ...base, slug: 'changed-ignored', marginFloorBps: '12.34', floorEnabled: '' }),
    false,
    { requireSlug: false },
  );
  assert.ok('values' in r);
  assert.equal('slug' in r.values, false);
  assert.equal(r.values.marginFloorBps, 1234);
  assert.equal(r.values.floorEnabled, false);
  assert.ok('values' in parsePoolForm(form({ ...base, shareWindowMinutes: '1440' }), true, { requireSlug: true }));
});

test('parsePoolForm rejects bad slug, names, prices, floor, status and large ints', () => {
  const bads: Record<string, string>[] = [
    { slug: 'Bad_Slug' },
    { slug: 'a' },
    { slug: 'a'.repeat(33) },
    { displayName: '' },
    { displayName: 'x'.repeat(201) },
    { inputCreditsPer1m: '0' },
    { inputCreditsPer1m: '1.5' },
    { outputCreditsPer1m: 'abc' },
    { cachedInputCreditsPer1m: '0' },
    { cachedInputCreditsPer1m: '1.5' },
    { cachedInputCreditsPer1m: 'abc' },
    { marginFloorBps: '-1' },
    { marginFloorBps: '100.01' },
    { marginFloorBps: '1.234' },
    { status: 'deleted' },
    { sortOrder: '-1' },
    { maxAttempts: '0' },
    { stickyTtlSeconds: '-1' },
    { shareWindowMinutes: '0' },
    { shareWindowMinutes: '1441' },
    { shareWindowMinutes: '1.5' },
    { shareMinSample: '-1' },
    { sortOrder: '2147483648' },
  ];
  for (const bad of bads) {
    const res = parsePoolForm(form({ ...base, ...bad }), true, { requireSlug: true });
    assert.ok('error' in res, `expected error for ${JSON.stringify(bad)}`);
  }
  const localized = parsePoolForm(form({ ...base, displayName: '' }), false, { requireSlug: true });
  assert.ok('error' in localized);
  assert.match(localized.error, /Nama tampilan/);
});

test('poolSlugConflictsWithModel compares after normalizeModelId', () => {
  assert.equal(poolSlugConflictsWithModel('flash', ['deepseek-chat', 'Flash']), 'Flash');
  assert.equal(poolSlugConflictsWithModel('deepseek-v4', ['deepseek-chat']), 'deepseek-chat');
  assert.equal(poolSlugConflictsWithModel('clean', ['deepseek-v4']), null);
});

test('poolDeleteMemberRefusalMessage returns the same bilingual refusal for delete and FK races', () => {
  assert.equal(
    poolDeleteMemberRefusalMessage(true, 'Fast chat', 2),
    'Pool "Fast chat" still has 2 model(s). Move those models to another pool or "No pool" before deleting it.',
  );
  assert.match(
    poolDeleteMemberRefusalMessage(false, 'Fast chat', 1),
    /masih memiliki 1 model.*sebelum menghapusnya/,
  );
});

test('isPgForeignKeyViolation detects direct and wrapped 23503 only', () => {
  assert.equal(isPgForeignKeyViolation({ code: '23503' }), true);
  assert.equal(isPgForeignKeyViolation({ cause: { code: '23503' } }), true);
  assert.equal(isPgForeignKeyViolation({ code: '23505' }), false);
  assert.equal(isPgForeignKeyViolation(null), false);
});

test('parseOptionalPgInt4Input enforces the int4 range for pool-entry cached costs', () => {
  assert.deepEqual(parseOptionalPgInt4Input('', true, 'Cached input cost / 1M', 'Biaya input cache / 1M'), { value: null });
  assert.deepEqual(parseOptionalPgInt4Input('0', true, 'Cached input cost / 1M', 'Biaya input cache / 1M'), { value: 0 });
  assert.deepEqual(parseOptionalPgInt4Input('2147483647', true, 'Cached input cost / 1M', 'Biaya input cache / 1M'), { value: 2_147_483_647 });
  for (const bad of ['2147483648', '-1', '1.5', 'abc']) {
    const res = parseOptionalPgInt4Input(bad, true, 'Cached input cost / 1M', 'Biaya input cache / 1M');
    assert.ok('error' in res, `expected error for ${bad}`);
    assert.match(res.error, /Cached input cost/);
  }
  const localized = parseOptionalPgInt4Input('2147483648', false, 'Cached input cost / 1M', 'Biaya input cache / 1M');
  assert.ok('error' in localized);
  assert.match(localized.error, /Biaya input cache/);
});
