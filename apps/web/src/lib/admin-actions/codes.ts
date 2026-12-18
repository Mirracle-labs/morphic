'use server';

import { revalidatePath } from 'next/cache';
import { and, eq } from 'drizzle-orm';
import { db, schema as s } from '@morphic/db';
import { isUuid } from '@/lib/model-form';
import { getServerTranslation } from '@/lib/i18n/server';
import { type AdminActionResult } from '@/lib/admin-action-result';
import { audit, intOrNull, randomCodeSuffix, requireAdminPerm } from './shared';

export type GenerateCodesState = { ok: boolean; message: string; codes: string[] };

/**
 * Admin-only redeem-code generator. Every field is validated server-side; the client form is
 * never trusted. Rewards are either a fixed credit amount or an existing active package.
 */
export async function createRedeemCodes(_prev: GenerateCodesState, formData: FormData): Promise<GenerateCodesState> {
  const admin = await requireAdminPerm('codes:write');
  const fail = (message: string): GenerateCodesState => ({ ok: false, message, codes: [] });

  // Code format: All redeem codes MUST be prefixed with "MP-".
  // If the admin typed a custom code (e.g. "LAUNCH50" or "MP-LAUNCH50"), normalize it so it always starts with "MP-".
  const rawPrefix = String(formData.get('prefix') ?? '').trim().toUpperCase();
  let customSuffix = '';
  if (rawPrefix) {
    customSuffix = rawPrefix.replace(/^MP-+/i, '').replace(/^MP/i, '').replace(/^-+/, '').trim();
    if (customSuffix && !/^[A-Z0-9][A-Z0-9-]{1,29}$/.test(customSuffix)) {
      return fail('Kode custom: minimal 2 karakter (huruf A-Z, angka, tanda -).');
    }
  }

  // Base prefix is always "MP"
  const prefix = customSuffix ? `MP-${customSuffix}` : 'MP';

  const count = intOrNull(formData.get('count')) ?? 1;
  if (!Number.isInteger(count) || count < 1 || count > 500) return fail('Jumlah kode harus 1-500.');

  const rewardType = String(formData.get('rewardType'));
  if (rewardType !== 'credits' && rewardType !== 'package') return fail('Tipe hadiah tidak valid.');

  let creditAmount: number | null = null;
  let packageId: string | null = null;
  if (rewardType === 'credits') {
    creditAmount = intOrNull(formData.get('creditAmount'));
    if (!creditAmount || !Number.isInteger(creditAmount) || creditAmount < 1 || creditAmount > 100_000_000) {
      return fail('Jumlah kredit harus 1 - 100.000.000.');
    }
  } else {
    packageId = String(formData.get('packageId') ?? '');
    const [pkg] = packageId
      ? await db
          .select({ id: s.packages.id })
          .from(s.packages)
          .where(and(eq(s.packages.id, packageId), eq(s.packages.status, 'active')))
          .limit(1)
      : [];
    if (!pkg) return fail('Pilih paket aktif.');
  }

  const maxRedemptions = intOrNull(formData.get('maxRedemptions'));
  if (maxRedemptions !== null && (!Number.isInteger(maxRedemptions) || maxRedemptions < 1 || maxRedemptions > 1_000_000)) {
    return fail('Batas pemakaian harus kosong (tanpa batas) atau 1 - 1.000.000.');
  }

  const expiresInDays = intOrNull(formData.get('expiresInDays')) ?? 0;
  if (![0, 7, 30, 90].includes(expiresInDays)) return fail('Masa berlaku tidak valid.');
  const expiresAt = expiresInDays ? new Date(Date.now() + expiresInDays * 86_400_000) : null;

  // Single code with custom text = vanity code (e.g. "MP-LAUNCH50").
  // Batches get a cryptographically-random suffix so codes are not enumerable (audit H2).
  // Empty custom text = random codes starting with "MP-" (e.g. "MP-K7X9P2M4N6").
  const vanity = count === 1 && customSuffix !== '';
  const codes = Array.from({ length: count }, () => {
    if (vanity) return prefix;
    return `${prefix}-${randomCodeSuffix(customSuffix ? 8 : 10)}`;
  });

  const inserted = await db
    .insert(s.redeemCodes)
    .values(
      codes.map((code) => ({
        code,
        name: prefix,
        rewardType: rewardType as 'credits' | 'package',
        creditAmount,
        packageId,
        maxRedemptions,
        expiresAt,
      })),
    )
    .onConflictDoNothing()
    .returning({ code: s.redeemCodes.code });

  if (inserted.length === 0) return fail(`Kode ${prefix} sudah ada. Pakai prefix lain.`);

  await audit(admin.id, 'generate_codes', 'redeem_code', null, {
    prefix,
    count: inserted.length,
    rewardType,
    creditAmount,
    packageId,
    maxRedemptions,
  });
  revalidatePath('/admin/codes');
  revalidatePath('/dashboard/redeem');
  return { ok: true, message: `${inserted.length} kode dibuat.`, codes: inserted.map((r) => r.code) };
}

export async function toggleRedeemCode(formData: FormData): Promise<AdminActionResult> {
  const admin = await requireAdminPerm('codes:write');
  const en = (await getServerTranslation()).locale === 'en';
  const id = String(formData.get('id') ?? '').trim();
  // The form states the wanted value, so a stale page cannot flip a disabled code back on.
  const wanted = formData.get('active');
  if (!isUuid(id) || (wanted !== 'true' && wanted !== 'false')) {
    return {
      ok: false,
      message: en ? 'Invalid redeem code request.' : 'Permintaan ubah status kode redeem tidak valid.',
    };
  }
  const active = wanted === 'true';
  const [rc] = await db
    .update(s.redeemCodes)
    .set({ active })
    .where(eq(s.redeemCodes.id, id))
    .returning({ id: s.redeemCodes.id, code: s.redeemCodes.code });
  if (!rc) {
    return { ok: false, message: en ? 'Redeem code not found.' : 'Kode redeem tidak ditemukan.' };
  }
  await audit(admin.id, active ? 'enable_code' : 'disable_code', 'redeem_code', id);
  revalidatePath('/admin/codes');
  revalidatePath('/dashboard/redeem');
  return {
    ok: true,
    message: active
      ? en
        ? `Redeem code ${rc.code} enabled.`
        : `Kode redeem ${rc.code} diaktifkan.`
      : en
        ? `Redeem code ${rc.code} disabled.`
        : `Kode redeem ${rc.code} dinonaktifkan.`,
  };
}
