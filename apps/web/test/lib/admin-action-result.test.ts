import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isNextNavigationError,
  formatActionError,
  parseCreditAdjustment,
  parseAnnouncementInput,
  formatCreditAdjustmentMessage,
  formatReconcileMessage,
  formatReleaseStuckMessage,
  formatSyncAbuseMessage,
} from '../../src/lib/admin-action-result.ts';

test('isNextNavigationError detects NEXT_REDIRECT and NEXT_NOT_FOUND digests without catching normal errors', () => {
  assert.equal(isNextNavigationError({ digest: 'NEXT_REDIRECT;replace;/admin/verify;307;' }), true);
  assert.equal(isNextNavigationError({ digest: 'NEXT_NOT_FOUND' }), true);
  assert.equal(isNextNavigationError({ digest: 'NEXT_HTTP_ERROR_FALLBACK;404' }), true);
  assert.equal(isNextNavigationError(new Error('NEXT_REDIRECT')), true);

  assert.equal(isNextNavigationError(new Error('Forbidden: admin step-up OTP required.')), false);
  assert.equal(isNextNavigationError(new Error('network failed')), false);
  assert.equal(isNextNavigationError(null), false);
  assert.equal(isNextNavigationError('boom'), false);
});

test('formatActionError surfaces readable messages and falls back on empty or generic Next production errors', () => {
  assert.equal(formatActionError(new Error('Forbidden: role "support" lacks "finance:write" permission.'), true), 'Forbidden: role "support" lacks "finance:write" permission.');
  assert.equal(
    formatActionError(new Error('An error occurred in the Server Components render. The specific message is omitted in production builds.'), false),
    'Terjadi kesalahan saat memproses aksi. Coba lagi.',
  );
  assert.equal(
    formatActionError(new Error('An error occurred in the Server Components render.'), true),
    'Action failed. Please try again.',
  );
  assert.equal(formatActionError(null, false), 'Terjadi kesalahan saat memproses aksi. Coba lagi.');
});

test('parseCreditAdjustment rejects blank, zero, non-integer, and out-of-range values', () => {
  assert.equal(parseCreditAdjustment('', true).ok, false);
  assert.equal(parseCreditAdjustment('0', false).ok, false);
  assert.equal(parseCreditAdjustment('12.5', true).ok, false);
  assert.equal(parseCreditAdjustment('abc', false).ok, false);

  const pos = parseCreditAdjustment('5000', false);
  assert.deepEqual(pos, { ok: true, amount: 5000 });

  const neg = parseCreditAdjustment('-250', true);
  assert.deepEqual(neg, { ok: true, amount: -250 });
});

test('parseAnnouncementInput validates required title/body and safe linkUrl', () => {
  assert.equal(parseAnnouncementInput('', 'Body', '', true).ok, false);
  assert.equal(parseAnnouncementInput('Title', '   ', '', false).ok, false);
  assert.equal(parseAnnouncementInput('Title', 'Body', 'javascript:alert(1)', true).ok, false);
  assert.equal(parseAnnouncementInput('Title', 'Body', '//evil.example', false).ok, false);

  const okInternal = parseAnnouncementInput('  Release 1  ', '  Details  ', '/models', true);
  assert.deepEqual(okInternal, { ok: true, title: 'Release 1', body: 'Details', linkUrl: '/models' });

  const okExternal = parseAnnouncementInput('Release 2', 'Details', 'https://morphic.id/docs', false);
  assert.deepEqual(okExternal, { ok: true, title: 'Release 2', body: 'Details', linkUrl: 'https://morphic.id/docs' });

  const okEmptyLink = parseAnnouncementInput('Release 3', 'Details', '', true);
  assert.deepEqual(okEmptyLink, { ok: true, title: 'Release 3', body: 'Details', linkUrl: null });
});

test('result message formatters include exact numbers and identities in both languages', () => {
  const idCredit = formatCreditAdjustmentMessage({ email: 'a@b.com', amount: 5000, newBalance: 12000, en: false });
  assert.match(idCredit, /\+5/);
  assert.match(idCredit, /a@b\.com/);
  assert.match(idCredit, /12/);

  const enCredit = formatCreditAdjustmentMessage({ email: 'a@b.com', amount: -200, newBalance: 800, en: true });
  assert.match(enCredit, /-200/);
  assert.match(enCredit, /a@b\.com/);
  assert.match(enCredit, /800/);

  assert.match(formatReconcileMessage({ email: 'u@x.com', before: 100, after: 250, en: true }), /100.*250/);
  assert.match(formatReconcileMessage({ email: 'u@x.com', before: 100, after: 100, en: false }), /u@x\.com/);

  assert.match(formatReleaseStuckMessage(0, true), /No expired/i);
  assert.match(formatReleaseStuckMessage(3, false), /3/);

  assert.match(formatSyncAbuseMessage({ candidates: 0, inserted: 0, en: false }), /Tidak ada/i);
  assert.match(formatSyncAbuseMessage({ candidates: 4, inserted: 0, en: true }), /4/);
  assert.match(formatSyncAbuseMessage({ candidates: 4, inserted: 2, en: false }), /2.*4/);
});
