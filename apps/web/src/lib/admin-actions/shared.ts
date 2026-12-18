import { revalidatePath } from 'next/cache';
import { db, schema as s } from '@morphic/db';
import { requireAdmin } from '@/lib/actions';
import { randomInt } from 'node:crypto';
import { invalidate } from '@/lib/memo';
import { type AdminPermission } from '@morphic/shared/admin-rbac';

/** A model, pool entry or provider changed: drop every cached view of the catalogue so it shows at once. */
export function invalidateCatalog() {
  invalidate('dashboard:model');
  invalidate('public:model');
  invalidate('admin:overview:breakers');
}

/** Pools affect model cards, billing cards and public pricing as well as the pools page. */
export function revalidatePoolViews() {
  invalidateCatalog();
  revalidatePath('/admin/pools');
  revalidatePath('/admin/models');
  revalidatePath('/dashboard/models');
  revalidatePath('/dashboard/billing');
  revalidatePath('/models');
  revalidatePath('/pricing');
  revalidatePath('/');
}

export const requireAdminPerm = (permission: AdminPermission) =>
  requireAdmin(permission, { mode: 'throw' });

export async function audit(adminId: string, action: string, entity: string, entityId: string | null, detail?: unknown) {
  await db.insert(s.adminAuditLog).values({
    adminId,
    action,
    entity,
    entityId,
    detail: detail ?? null,
  });
}

// Unambiguous alphabet (no 0/O/1/I) for redeem-code suffixes.
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** Cryptographically-random redeem-code suffix (audit H2 — replaces Math.random). */
export function randomCodeSuffix(len = 12): string {
  let out = '';
  for (let i = 0; i < len; i++) out += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return out;
}

export function optionalInt(v: FormDataEntryValue | null): number | null {
  const n = Number(String(v ?? '').trim() || NaN);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

export type ModelActionResult = { ok: boolean; message: string };

export function extractPgCode(err: unknown): string | undefined {
  const rec = err as { cause?: { code?: unknown }; code?: unknown } | null | undefined;
  if (typeof rec?.cause?.code === 'string') return rec.cause.code;
  if (typeof rec?.code === 'string') return rec.code;
  return undefined;
}

export async function checkCatalogWriteAdmin(en: boolean) {
  try {
    const admin = await requireAdminPerm('catalog:write');
    return { ok: true as const, admin };
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    const code = msg.startsWith('Unauthorized')
      ? 'unauthorized'
      : msg.includes('login OTP') || msg.includes('MFA')
        ? 'mfa_required'
        : msg.includes('step-up OTP')
          ? 'step_up_required'
          : 'forbidden';
    console.warn('[admin-actions] catalog:write denied:', { code, msg });

    const messages: Record<typeof code, { en: string; id: string }> = {
      unauthorized: {
        en: 'Your session expired. Please sign in again.',
        id: 'Sesi Anda berakhir. Silakan masuk kembali.',
      },
      mfa_required: {
        en: 'Enable Login OTP (MFA) in dashboard settings before editing models.',
        id: 'Aktifkan Login OTP (MFA) di pengaturan sebelum mengubah model.',
      },
      step_up_required: {
        en: 'Your admin session needs OTP verification again. Reload the page.',
        id: 'Sesi admin perlu verifikasi OTP ulang. Muat ulang halaman.',
      },
      forbidden: {
        en: 'Your account does not have permission to edit the model catalog.',
        id: 'Akun Anda tidak memiliki izin untuk mengubah katalog model.',
      },
    };
    const localized = en ? messages[code].en : messages[code].id;
    return { ok: false as const, message: `${localized} (kode: ${code})` };
  }
}

export function formatCatalogDbError(
  pgCode: string | undefined,
  en: boolean,
  options?: { publicModelId?: string; duplicateFallbackEn?: string; duplicateFallbackId?: string },
): string {
  const codeTag = pgCode || 'unexpected';
  if (pgCode === '23505') {
    if (options?.publicModelId) {
      return en
        ? `A model with Public ID "${options.publicModelId}" already exists. (kode: 23505)`
        : `Model dengan Public ID "${options.publicModelId}" sudah ada. (kode: 23505)`;
    }
    const dupMsg = en
      ? (options?.duplicateFallbackEn ?? 'Duplicate record already exists.')
      : (options?.duplicateFallbackId ?? 'Data duplikat sudah ada.');
    return `${dupMsg} (kode: 23505)`;
  }
  if (pgCode === '23503') {
    return en
      ? 'Referenced provider or model was not found in the database. (kode: 23503)'
      : 'Provider atau model rujukan tidak ditemukan di database. (kode: 23503)';
  }
  if (pgCode === '22P02' || pgCode === '22003') {
    return en
      ? `Input format or number range is invalid. (kode: ${pgCode})`
      : `Format input atau rentang angka tidak valid. (kode: ${pgCode})`;
  }
  return en
    ? `Failed to save changes. Check server logs for details. (kode: ${codeTag})`
    : `Gagal menyimpan perubahan. Periksa log server untuk detail. (kode: ${codeTag})`;
}

export function positiveIntOrNull(v: FormDataEntryValue | null): number | null {
  const n = Number(String(v ?? '').trim() || NaN);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export const intOrNull = (v: FormDataEntryValue | null) => {
  const str = String(v ?? '').trim();
  if (!str) return null;
  const n = Number(str);
  return Number.isSafeInteger(n) ? n : NaN;
};
