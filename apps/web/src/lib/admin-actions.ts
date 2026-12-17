'use server';

import { revalidatePath } from 'next/cache';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db, withTransaction, schema as s } from '@morphic/db';
import { grantCredits, getBalance, reconcileBalance, sweepExpiredReservations } from '@morphic/db/billing';
import {
  previewModelDelete,
  deleteModelSafe,
  previewProviderDelete,
  deleteProviderSafe,
  type ModelDeleteBlockers,
  type ModelDeletePreview,
  type ProviderDeletePreview,
  type ProviderModelAction,
} from '@morphic/db/catalog-delete';
import { requireAdmin } from '@/lib/actions';
import { softDeleteUser } from '@/lib/account-deletion';
import { randomInt } from 'node:crypto';
import { normalizeCatalog, type CatalogResult } from '@/lib/provider-catalog';
import { ALERTS_TTL_MS, loadAlerts } from '@/lib/admin-insights';
import { invalidate, memo } from '@/lib/memo';
import { invalidateIdrPerUsdCache } from '@/lib/money';
import { parsePackageForm } from '@/lib/package-form';
import {
  findPoolSlugConflict,
  isUuid,
  parseModelForm,
  poolSlugConflictMessage,
} from '@/lib/model-form';
import {
  isPgForeignKeyViolation,
  parseOptionalPgInt4Input,
  parsePoolForm,
  poolDeleteMemberRefusalMessage,
  poolSlugConflictsWithModel,
} from '@/lib/pool-form';
import { getServerTranslation } from '@/lib/i18n/server';
import {
  formatCreditAdjustmentMessage,
  formatReconcileMessage,
  formatReleaseStuckMessage,
  formatSyncAbuseMessage,
  parseAnnouncementInput,
  parseCreditAdjustment,
  type AdminActionResult,
} from '@/lib/admin-action-result';
import { IDR_PER_USD, multiplier, UNLIMITED_MAX_OUTPUT_MULTIPLIER } from '@morphic/shared/credits';
import {
  IDR_PER_USD_MAX,
  IDR_PER_USD_MIN,
  isSameRateUpdate,
  parseIdrPerUsdInput,
  parseStoredRate,
  rescaleStoredCosts,
} from '@/lib/rate-rescale';
import { isUserRole, type AdminPermission } from '@morphic/shared/admin-rbac';
import { sendEmail } from '@morphic/shared/email';

/** A model, pool entry or provider changed: drop every cached view of the catalogue so it shows at once. */
function invalidateCatalog() {
  invalidate('dashboard:model');
  invalidate('public:model');
  invalidate('admin:overview:breakers');
}

/** Pools affect model cards, billing cards and public pricing as well as the pools page. */
function revalidatePoolViews() {
  invalidateCatalog();
  revalidatePath('/admin/pools');
  revalidatePath('/admin/models');
  revalidatePath('/dashboard/models');
  revalidatePath('/dashboard/billing');
  revalidatePath('/models');
  revalidatePath('/pricing');
  revalidatePath('/');
}

const requireAdminPerm = (permission: AdminPermission) =>
  requireAdmin(permission, { mode: 'throw' });

async function audit(adminId: string, action: string, entity: string, entityId: string | null, detail?: unknown) {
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
function randomCodeSuffix(len = 12): string {
  let out = '';
  for (let i = 0; i < len; i++) out += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return out;
}

export async function toggleUserSuspension(formData: FormData): Promise<AdminActionResult> {
  const admin = await requireAdminPerm('users:write');
  const en = (await getServerTranslation()).locale === 'en';
  const id = String(formData.get('id') ?? '').trim();
  if (!isUuid(id)) {
    return { ok: false, message: en ? 'Invalid user ID.' : 'ID pengguna tidak valid.' };
  }
  if (id === admin.id) {
    return {
      ok: false,
      message: en
        ? 'You cannot suspend or unsuspend your own account.'
        : 'Anda tidak dapat menangguhkan akun Anda sendiri.',
    };
  }
  const [u] = await db
    .select({ suspended: s.users.suspended, email: s.users.email, deletedAt: s.users.deletedAt })
    .from(s.users)
    .where(eq(s.users.id, id))
    .limit(1);
  if (!u) {
    return { ok: false, message: en ? 'User not found.' : 'Pengguna tidak ditemukan.' };
  }
  const nextSuspended = !u.suspended;
  await db.update(s.users).set({ suspended: nextSuspended }).where(eq(s.users.id, id));
  await audit(admin.id, u.suspended ? 'unsuspend' : 'suspend', 'user', id);
  if (nextSuspended && !u.deletedAt && u.email) {
    void sendEmail({
      to: u.email,
      subject: 'Akun Morphic Anda ditangguhkan (suspended)',
      text: 'Akun Morphic Anda telah ditangguhkan sementara oleh administrator sehingga akses API key dan dashboard dihentikan.\n\nJika Anda merasa ini adalah kekeliruan atau ingin mengajukan klarifikasi, hubungi tim dukungan kami di support@morphic.id.',
      html: '<p>Akun Morphic Anda telah <b>ditangguhkan sementara</b> oleh administrator sehingga akses API key dan dashboard dihentikan.</p><p>Jika Anda merasa ini adalah kekeliruan atau ingin mengajukan klarifikasi, hubungi tim dukungan kami di <a href="mailto:support@morphic.id">support@morphic.id</a>.</p>',
    }).catch((err) => console.error('[toggleUserSuspension] suspension email failed:', err));
  }
  revalidatePath('/admin/users');
  return {
    ok: true,
    message: nextSuspended
      ? en
        ? `Account ${u.email} suspended.`
        : `Akun ${u.email} ditangguhkan.`
      : en
        ? `Account ${u.email} restored (unsuspended).`
        : `Akun ${u.email} diaktifkan kembali.`,
  };
}

export async function updateUserRole(formData: FormData): Promise<AdminActionResult> {
  const admin = await requireAdminPerm('users:role');
  const en = (await getServerTranslation()).locale === 'en';
  const id = String(formData.get('id') ?? '').trim();
  const nextRole = String(formData.get('role') ?? '').trim();
  if (!isUuid(id) || !isUserRole(nextRole)) {
    return {
      ok: false,
      message: en ? 'Invalid user ID or role.' : 'ID pengguna atau role tidak valid.',
    };
  }
  if (id === admin.id) {
    return {
      ok: false,
      message: en
        ? 'You cannot change your own account role.'
        : 'Anda tidak dapat mengubah role akun Anda sendiri.',
    };
  }
  const [target] = await db
    .select({ id: s.users.id, email: s.users.email, role: s.users.role })
    .from(s.users)
    .where(eq(s.users.id, id))
    .limit(1);
  if (!target) {
    return { ok: false, message: en ? 'User not found.' : 'Pengguna tidak ditemukan.' };
  }
  if (target.role === nextRole) {
    return {
      ok: true,
      message: en
        ? `Role for ${target.email} is already ${nextRole}.`
        : `Role ${target.email} sudah ${nextRole}.`,
    };
  }
  await db
    .update(s.users)
    .set({ role: nextRole, updatedAt: new Date() })
    .where(eq(s.users.id, id));
  await audit(admin.id, 'update_role', 'user', id, {
    email: target.email,
    previousRole: target.role,
    newRole: nextRole,
  });
  revalidatePath('/admin/users');
  return {
    ok: true,
    message: en
      ? `Role for ${target.email} changed from ${target.role} to ${nextRole}.`
      : `Role ${target.email} diubah dari ${target.role} menjadi ${nextRole}.`,
  };
}

export async function adjustUserCredits(formData: FormData): Promise<AdminActionResult> {
  const admin = await requireAdminPerm('finance:write');
  const en = (await getServerTranslation()).locale === 'en';
  const id = String(formData.get('id') ?? '').trim();
  if (!isUuid(id)) {
    return { ok: false, message: en ? 'Invalid user ID.' : 'ID pengguna tidak valid.' };
  }
  const parsed = parseCreditAdjustment(String(formData.get('amount') ?? ''), en);
  if (!parsed.ok) return parsed;

  const [user] = await db
    .select({ id: s.users.id, email: s.users.email })
    .from(s.users)
    .where(eq(s.users.id, id))
    .limit(1);
  if (!user) {
    return { ok: false, message: en ? 'User not found.' : 'Pengguna tidak ditemukan.' };
  }

  await grantCredits({
    userId: id,
    amount: parsed.amount,
    entryType: 'admin_adjustment',
    reference: `admin:${admin.id}`,
  });
  const newBalance = await getBalance(id);
  await audit(admin.id, 'adjust_credits', 'user', id, { amount: parsed.amount, newBalance });
  revalidatePath('/admin/users');
  return {
    ok: true,
    message: formatCreditAdjustmentMessage({
      email: user.email,
      amount: parsed.amount,
      newBalance,
      en,
    }),
  };
}

export async function deleteUserByAdmin(formData: FormData) {
  const admin = await requireAdminPerm('users:delete');
  const id = String(formData.get('id') || '');
  if (!id) return;

  if (id === admin.id) {
    throw new Error('Anda tidak dapat menghapus akun admin Anda sendiri.');
  }

  const [target] = await db
    .select({ id: s.users.id, email: s.users.email, role: s.users.role })
    .from(s.users)
    .where(eq(s.users.id, id))
    .limit(1);

  if (!target) return;

  // Soft-delete: a hard delete would be refused by the ledger/payments FKs (financial retention).
  await softDeleteUser(id);
  await audit(admin.id, 'delete', 'user', id, { email: target.email, role: target.role });

  revalidatePath('/admin/users');
}

function optionalInt(v: FormDataEntryValue | null): number | null {
  const n = Number(String(v ?? '').trim() || NaN);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

export type ModelActionResult = { ok: boolean; message: string };

function extractPgCode(err: unknown): string | undefined {
  const rec = err as { cause?: { code?: unknown }; code?: unknown } | null | undefined;
  if (typeof rec?.cause?.code === 'string') return rec.cause.code;
  if (typeof rec?.code === 'string') return rec.code;
  return undefined;
}

async function checkCatalogWriteAdmin(en: boolean) {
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

function formatCatalogDbError(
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

export async function saveModel(formData: FormData): Promise<ModelActionResult> {
  const en = (await getServerTranslation()).locale === 'en';
  const authCheck = await checkCatalogWriteAdmin(en);
  if (!authCheck.ok) return { ok: false, message: authCheck.message };

  const id = String(formData.get('id') || '').trim();
  if (id && !isUuid(id)) {
    return {
      ok: false,
      message: en ? 'Invalid model ID. (kode: invalid_id)' : 'ID model tidak valid. (kode: invalid_id)',
    };
  }

  const parsed = parseModelForm(formData, en);
  if ('error' in parsed) return { ok: false, message: parsed.error };
  const { values, warnings } = parsed;

  try {
    const [[provider], poolRows] = await Promise.all([
      db
        .select({ id: s.providers.id })
        .from(s.providers)
        .where(eq(s.providers.id, values.providerId))
        .limit(1),
      db.select({ id: s.modelPools.id, slug: s.modelPools.slug }).from(s.modelPools),
    ]);
    if (!provider) {
      return {
        ok: false,
        message: en
          ? 'Selected provider was not found. (kode: provider_not_found)'
          : 'Provider yang dipilih tidak ditemukan. (kode: provider_not_found)',
      };
    }
    const slugConflict = findPoolSlugConflict(
      values.publicModelId,
      poolRows.map((row) => row.slug),
    );
    if (slugConflict) {
      return { ok: false, message: poolSlugConflictMessage(values.publicModelId, slugConflict, en) };
    }
    if (values.poolId && !poolRows.some((row) => row.id === values.poolId)) {
      return {
        ok: false,
        message: en
          ? 'Selected pool was not found. (kode: pool_not_found)'
          : 'Pool yang dipilih tidak ditemukan. (kode: pool_not_found)',
      };
    }

    if (id) {
      const [updated] = await db
        .update(s.models)
        .set({ ...values, updatedAt: new Date() })
        .where(eq(s.models.id, id))
        .returning({ id: s.models.id });
      if (!updated) {
        return {
          ok: false,
          message: en ? 'Model not found. (kode: model_not_found)' : 'Model tidak ditemukan. (kode: model_not_found)',
        };
      }
      await audit(authCheck.admin.id, 'update', 'model', id, values);
    } else {
      const [created] = await db.insert(s.models).values(values).returning({ id: s.models.id });
      await audit(authCheck.admin.id, 'create', 'model', created!.id, values);
    }
  } catch (err) {
    const pgCode = extractPgCode(err);
    console.error('[saveModel] failed:', { pgCode, id: id || null, publicModelId: values.publicModelId, err });
    return {
      ok: false,
      message: formatCatalogDbError(pgCode, en, { publicModelId: values.publicModelId }),
    };
  }

  revalidatePath('/admin/models');
  invalidateCatalog();
  revalidatePath('/dashboard/models');
  revalidatePath('/dashboard/billing');
  revalidatePath('/models');
  revalidatePath('/pricing');
  const baseMessage = id
    ? en
      ? `Model "${values.publicModelId}" updated.`
      : `Model "${values.publicModelId}" berhasil diperbarui.`
    : en
      ? `Model "${values.publicModelId}" created.`
      : `Model "${values.publicModelId}" berhasil dibuat.`;
  const message = warnings.length
    ? `${baseMessage}${en ? ' Warning: ' : ' Peringatan: '}${warnings.join(' ')}`
    : baseMessage;
  return { ok: true, message };
}

function formatModelBlockers(blockers: ModelDeleteBlockers, en: boolean): string[] {
  return [
    blockers.activeEntitlements > 0 &&
      (en
        ? `${blockers.activeEntitlements} active entitlement(s) for this model`
        : `${blockers.activeEntitlements} jatah (entitlement) aktif untuk model ini`),
    blockers.activeReservations > 0 &&
      (en
        ? `${blockers.activeReservations} in-flight reservation(s)`
        : `${blockers.activeReservations} reservasi masih berjalan`),
    blockers.openPayments > 0 &&
      (en
        ? `${blockers.openPayments} open payment(s) for this model's packages`
        : `${blockers.openPayments} pembayaran masih terbuka untuk paket model ini`),
    blockers.unredeemedGiftCards > 0 &&
      (en
        ? `${blockers.unredeemedGiftCards} unredeemed gift card(s) for this model/package`
        : `${blockers.unredeemedGiftCards} gift card belum ditukar untuk model/paket ini`),
  ].filter((x): x is string => Boolean(x));
}

function formatMissingConsents(
  missing: Array<'deactivatePackages' | 'deactivateRedeemCodes'> | undefined,
  en: boolean,
): string {
  const parts = (missing ?? []).map((item) =>
    item === 'deactivatePackages'
      ? en
        ? 'deactivate active packages'
        : 'nonaktifkan paket aktif'
      : en
        ? 'disable active redeem codes'
        : 'matikan kode redeem aktif',
  );
  return parts.join(en ? ' and ' : ' dan ');
}

export async function getModelDeletePreview(
  modelId: string,
): Promise<{ ok: true; preview: ModelDeletePreview } | { ok: false; message: string }> {
  await requireAdminPerm('catalog:write');
  const en = (await getServerTranslation()).locale === 'en';
  if (!isUuid(modelId)) {
    return { ok: false, message: en ? 'Model not found.' : 'Model tidak ditemukan.' };
  }
  const preview = await previewModelDelete(modelId);
  if (!preview) {
    return { ok: false, message: en ? 'Model not found.' : 'Model tidak ditemukan.' };
  }
  return { ok: true, preview };
}

export async function deactivateModel(formData: FormData): Promise<{ ok: boolean; message: string }> {
  const admin = await requireAdminPerm('catalog:write');
  const en = (await getServerTranslation()).locale === 'en';
  const id = String(formData.get('id') || '').trim();
  if (!isUuid(id)) {
    return { ok: false, message: en ? 'Model not found.' : 'Model tidak ditemukan.' };
  }

  const [updated] = await db
    .update(s.models)
    .set({ status: 'inactive', updatedAt: new Date() })
    .where(eq(s.models.id, id))
    .returning({
      id: s.models.id,
      publicModelId: s.models.publicModelId,
      displayName: s.models.displayName,
    });

  if (!updated) {
    return { ok: false, message: en ? 'Model not found.' : 'Model tidak ditemukan.' };
  }

  await audit(admin.id, 'deactivate', 'model', id, {
    publicModelId: updated.publicModelId,
    displayName: updated.displayName,
    newStatus: 'inactive',
  });

  revalidatePath('/admin/models');
  invalidateCatalog();
  revalidatePath('/dashboard/models');
  const label = updated.displayName || updated.publicModelId;
  return {
    ok: true,
    message: en
      ? `Model "${label}" deactivated (status set to inactive).`
      : `Model "${label}" dinonaktifkan (status menjadi inactive).`,
  };
}

export async function deleteModel(
  formData: FormData,
): Promise<{ deleted: boolean; message: string; reason?: string; preview?: ModelDeletePreview }> {
  const admin = await requireAdminPerm('catalog:write');
  const en = (await getServerTranslation()).locale === 'en';
  const id = String(formData.get('id') || '').trim();
  if (!isUuid(id)) {
    return { deleted: false, message: en ? 'Model ID not found.' : 'ID model tidak ditemukan.' };
  }

  const deactivatePackages = formData.get('deactivatePackages') === 'true';
  const deactivateRedeemCodes = formData.get('deactivateRedeemCodes') === 'true';

  const result = await deleteModelSafe(id, { deactivatePackages, deactivateRedeemCodes });
  if (!result.ok) {
    if (result.reason === 'not_found') {
      return {
        deleted: false,
        reason: result.reason,
        message: en ? 'Model not found.' : 'Model tidak ditemukan.',
      };
    }
    const name = result.preview?.model.displayName || result.preview?.model.publicModelId || id;
    if (result.reason === 'blocked' && result.preview) {
      const blockers = formatModelBlockers(result.preview.blockers, en);
      return {
        deleted: false,
        reason: result.reason,
        preview: result.preview,
        message: en
          ? `"${name}" can't be deleted yet: ${blockers.join('; ')}. Deactivate the model instead to hide it from new requests.`
          : `"${name}" belum bisa dihapus: ${blockers.join('; ')}. Nonaktifkan model sebagai gantinya agar tidak dipakai lagi.`,
      };
    }
    return {
      deleted: false,
      reason: result.reason,
      preview: result.preview,
      message: en
        ? `Confirm required actions before deleting "${name}": ${formatMissingConsents(result.missingConsents, en)}.`
        : `Setujui tindakan wajib sebelum menghapus "${name}": ${formatMissingConsents(result.missingConsents, en)}.`,
    };
  }

  await audit(admin.id, 'delete', 'model', id, {
    publicModelId: result.deletedModel.publicModelId,
    displayName: result.deletedModel.displayName,
    deletedPoolEntryCount: result.deletedPoolEntryCount,
    deactivatedPackageIds: result.deactivatedPackageIds,
    deactivatedRedeemCodeIds: result.deactivatedRedeemCodeIds,
  });

  revalidatePath('/admin/models');
  invalidateCatalog();
  revalidatePath('/dashboard/models');
  if (result.deactivatedPackageIds.length > 0) {
    revalidatePath('/admin/packages');
    revalidatePath('/dashboard/billing');
  }
  if (result.deactivatedRedeemCodeIds.length > 0) {
    revalidatePath('/admin/codes');
  }
  const label = result.deletedModel.displayName || result.deletedModel.publicModelId;
  return {
    deleted: true,
    message: en ? `Model "${label}" deleted.` : `Model "${label}" berhasil dihapus.`,
  };
}

function positiveIntOrNull(v: FormDataEntryValue | null): number | null {
  const n = Number(String(v ?? '').trim() || NaN);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Create or update a `model_provider_pool` entry (FIX-P1-03).
 * Enforces D9 (`contextLength >= model.contextLength`) and writes an audit trail row.
 */
export async function saveModelPoolEntry(formData: FormData): Promise<ModelActionResult> {
  const en = (await getServerTranslation()).locale === 'en';
  const authCheck = await checkCatalogWriteAdmin(en);
  if (!authCheck.ok) return { ok: false, message: authCheck.message };

  const id = String(formData.get('id') || '').trim();
  const modelId = String(formData.get('modelId') || '').trim();
  const providerId = String(formData.get('providerId') || '').trim();
  const providerModelId = String(formData.get('providerModelId') || '').trim();
  if ((id && !isUuid(id)) || !isUuid(modelId) || !isUuid(providerId) || !providerModelId) {
    return {
      ok: false,
      message: en
        ? 'Model, Provider, and Provider Model ID are required. (kode: invalid_input)'
        : 'Model, Provider, dan Provider Model ID wajib diisi. (kode: invalid_input)',
    };
  }

  try {
    const [model] = await db
      .select({ id: s.models.id, contextLength: s.models.contextLength, publicModelId: s.models.publicModelId })
      .from(s.models)
      .where(eq(s.models.id, modelId))
      .limit(1);
    if (!model) {
      return {
        ok: false,
        message: en ? 'Model not found. (kode: model_not_found)' : 'Model tidak ditemukan. (kode: model_not_found)',
      };
    }

    const priority = Math.max(1, Number(formData.get('priority') || 1) || 1);
    const weight = Math.max(1, Number(formData.get('weight') || 100) || 100);
    const rawContextStr = String(formData.get('contextLength') || '').trim();
    const rawContext = rawContextStr === '' ? model.contextLength : Number(rawContextStr);
    if (!Number.isSafeInteger(rawContext) || rawContext <= 0) {
      return {
        ok: false,
        message: en
          ? 'Context length must be a positive whole number. (kode: invalid_input)'
          : 'Context length harus bilangan bulat positif. (kode: invalid_input)',
      };
    }
    const contextLength = rawContext;
    if (contextLength < model.contextLength) {
      return {
        ok: false,
        message: en
          ? `Pool entry context length (${contextLength}) cannot be lower than model context length (${model.contextLength}). (kode: context_too_low)`
          : `Context length pool entry (${contextLength}) tidak boleh di bawah context length model (${model.contextLength}). (kode: context_too_low)`,
      };
    }

    const parsedCachedCost = parseOptionalPgInt4Input(
      formData.get('costCachedInputPer1m'),
      en,
      'Cached input cost / 1M',
      'Biaya input cache / 1M',
    );
    if ('error' in parsedCachedCost) return { ok: false, message: parsedCachedCost.error };

    const values = {
      modelId,
      providerId,
      providerModelId,
      priority: Number.isSafeInteger(priority) ? priority : 1,
      weight: Number.isSafeInteger(weight) ? weight : 100,
      contextLength,
      maxOutputTokens: positiveIntOrNull(formData.get('maxOutputTokens')),
      costInputPer1m: optionalInt(formData.get('costInputPer1m')),
      costOutputPer1m: optionalInt(formData.get('costOutputPer1m')),
      costCachedInputPer1m: parsedCachedCost.value,
      ttfbTimeoutMs: positiveIntOrNull(formData.get('ttfbTimeoutMs')),
      supportsTools: formData.get('supportsTools') === 'on' || formData.get('supportsTools') === 'true',
      supportsParallelTools:
        formData.get('supportsParallelTools') === 'on' || formData.get('supportsParallelTools') === 'true',
      supportsReasoning: formData.get('supportsReasoning') === 'on' || formData.get('supportsReasoning') === 'true',
      reasoningEchoRequired:
        formData.get('reasoningEchoRequired') === 'on' || formData.get('reasoningEchoRequired') === 'true',
      supportsVision: formData.get('supportsVision') === 'on' || formData.get('supportsVision') === 'true',
      usageInStream: formData.get('usageInStream') === 'on' || formData.get('usageInStream') === 'true',
      isEnabled: formData.has('isEnabled')
        ? formData.get('isEnabled') === 'on' || formData.get('isEnabled') === 'true'
        : true,
      updatedAt: new Date(),
    };

    if (id) {
      await db.update(s.modelProviderPool).set(values).where(eq(s.modelProviderPool.id, id));
      await audit(authCheck.admin.id, 'update', 'model_provider_pool', id, values);
    } else {
      const [existing] = await db
        .select({ id: s.modelProviderPool.id })
        .from(s.modelProviderPool)
        .where(and(eq(s.modelProviderPool.modelId, modelId), eq(s.modelProviderPool.providerId, providerId)))
        .limit(1);
      if (existing) {
        await db.update(s.modelProviderPool).set(values).where(eq(s.modelProviderPool.id, existing.id));
        await audit(authCheck.admin.id, 'update', 'model_provider_pool', existing.id, values);
      } else {
        const [created] = await db.insert(s.modelProviderPool).values(values).returning({ id: s.modelProviderPool.id });
        await audit(authCheck.admin.id, 'create', 'model_provider_pool', created!.id, values);
      }
    }
  } catch (err) {
    const pgCode = extractPgCode(err);
    console.error('[saveModelPoolEntry] failed:', { pgCode, id: id || null, modelId, providerId, err });
    return {
      ok: false,
      message: formatCatalogDbError(pgCode, en, {
        duplicateFallbackEn: 'This provider is already registered in the pool for this model.',
        duplicateFallbackId: 'Provider ini sudah terdaftar di pool untuk model tersebut.',
      }),
    };
  }

  revalidatePath('/admin/models');
  invalidateCatalog();
  return {
    ok: true,
    message: en ? 'Pool entry saved.' : 'Pool entry berhasil disimpan.',
  };
}

export async function toggleModelPoolEntry(formData: FormData): Promise<AdminActionResult> {
  const admin = await requireAdminPerm('catalog:write');
  const en = (await getServerTranslation()).locale === 'en';
  const id = String(formData.get('id') || '').trim();
  if (!isUuid(id)) {
    return { ok: false, message: en ? 'Invalid pool entry ID.' : 'ID entri pool tidak valid.' };
  }
  const [entry] = await db
    .select({
      id: s.modelProviderPool.id,
      isEnabled: s.modelProviderPool.isEnabled,
      publicModelId: s.models.publicModelId,
      providerName: s.providers.name,
    })
    .from(s.modelProviderPool)
    .innerJoin(s.models, eq(s.modelProviderPool.modelId, s.models.id))
    .innerJoin(s.providers, eq(s.modelProviderPool.providerId, s.providers.id))
    .where(eq(s.modelProviderPool.id, id))
    .limit(1);
  if (!entry) {
    return { ok: false, message: en ? 'Pool entry not found.' : 'Entri pool tidak ditemukan.' };
  }
  const nextEnabled = !entry.isEnabled;
  await db
    .update(s.modelProviderPool)
    .set({ isEnabled: nextEnabled, updatedAt: new Date() })
    .where(eq(s.modelProviderPool.id, id));
  await audit(admin.id, nextEnabled ? 'enable_pool_entry' : 'disable_pool_entry', 'model_provider_pool', id);
  revalidatePath('/admin/models');
  invalidateCatalog();
  return {
    ok: true,
    message: nextEnabled
      ? en
        ? `Pool entry ${entry.publicModelId} (${entry.providerName}) enabled.`
        : `Entri pool ${entry.publicModelId} (${entry.providerName}) diaktifkan.`
      : en
        ? `Pool entry ${entry.publicModelId} (${entry.providerName}) disabled.`
        : `Entri pool ${entry.publicModelId} (${entry.providerName}) dinonaktifkan.`,
  };
}

export async function deleteModelPoolEntry(formData: FormData): Promise<AdminActionResult> {
  const admin = await requireAdminPerm('catalog:write');
  const en = (await getServerTranslation()).locale === 'en';
  const id = String(formData.get('id') || '').trim();
  if (!isUuid(id)) {
    return { ok: false, message: en ? 'Invalid pool entry ID.' : 'ID entri pool tidak valid.' };
  }
  const [entry] = await db
    .select({
      id: s.modelProviderPool.id,
      modelId: s.modelProviderPool.modelId,
      providerId: s.modelProviderPool.providerId,
      providerModelId: s.modelProviderPool.providerModelId,
      publicModelId: s.models.publicModelId,
      providerName: s.providers.name,
    })
    .from(s.modelProviderPool)
    .innerJoin(s.models, eq(s.modelProviderPool.modelId, s.models.id))
    .innerJoin(s.providers, eq(s.modelProviderPool.providerId, s.providers.id))
    .where(eq(s.modelProviderPool.id, id))
    .limit(1);
  if (!entry) {
    return { ok: false, message: en ? 'Pool entry not found.' : 'Entri pool tidak ditemukan.' };
  }
  await db.delete(s.modelProviderPool).where(eq(s.modelProviderPool.id, id));
  await audit(admin.id, 'delete', 'model_provider_pool', id, entry);
  revalidatePath('/admin/models');
  invalidateCatalog();
  return {
    ok: true,
    message: en
      ? `Pool entry ${entry.publicModelId} (${entry.providerName}) deleted.`
      : `Entri pool ${entry.publicModelId} (${entry.providerName}) berhasil dihapus.`,
  };
}

// ── Model pools ───────────────────────────────────────────────────────────────

const API_PICKUP_EN = 'The API picks the change up within 30 seconds.';
const API_PICKUP_ID = 'API mengambil perubahan ini dalam 30 detik.';

export async function createPool(formData: FormData): Promise<AdminActionResult> {
  const admin = await requireAdminPerm('catalog:write');
  const en = (await getServerTranslation()).locale === 'en';
  const parsed = parsePoolForm(formData, en, { requireSlug: true });
  if ('error' in parsed) return { ok: false, message: parsed.error };
  const { values } = parsed;

  const modelRows = await db.select({ publicModelId: s.models.publicModelId }).from(s.models);
  const conflict = poolSlugConflictsWithModel(
    values.slug!,
    modelRows.map((row) => row.publicModelId),
  );
  if (conflict) {
    return {
      ok: false,
      message: en
        ? `Pool slug "${values.slug}" matches the model Public Model ID "${conflict}" after normalization. Choose a different slug. (kode: pool_slug_conflict)`
        : `Slug pool "${values.slug}" sama dengan Public Model ID "${conflict}" setelah normalisasi. Pilih slug lain. (kode: pool_slug_conflict)`,
    };
  }

  try {
    const [created] = await db
      .insert(s.modelPools)
      .values({ ...values, slug: values.slug!, updatedBy: admin.id })
      .returning({ id: s.modelPools.id, slug: s.modelPools.slug, displayName: s.modelPools.displayName });
    await audit(admin.id, 'create_pool', 'model_pool', created!.id, values);
    revalidatePoolViews();
    return {
      ok: true,
      message: en
        ? `Pool "${created!.displayName}" (${created!.slug}) created. ${API_PICKUP_EN}`
        : `Pool "${created!.displayName}" (${created!.slug}) berhasil dibuat. ${API_PICKUP_ID}`,
    };
  } catch (err) {
    const pgCode = extractPgCode(err);
    console.error('[createPool] failed:', { pgCode, slug: values.slug, err });
    if (pgCode === '23505') {
      return {
        ok: false,
        message: en
          ? `Pool slug "${values.slug}" is already used. Choose a different slug. (kode: 23505)`
          : `Slug pool "${values.slug}" sudah dipakai. Pilih slug lain. (kode: 23505)`,
      };
    }
    return {
      ok: false,
      message: en
        ? `Failed to create pool. Check server logs for details. (kode: ${pgCode ?? 'unexpected'})`
        : `Gagal membuat pool. Periksa log server untuk detail. (kode: ${pgCode ?? 'unexpected'})`,
    };
  }
}

export async function updatePool(formData: FormData): Promise<AdminActionResult> {
  const admin = await requireAdminPerm('catalog:write');
  const en = (await getServerTranslation()).locale === 'en';
  const id = String(formData.get('id') ?? '').trim();
  if (!isUuid(id)) {
    return { ok: false, message: en ? 'Invalid pool ID.' : 'ID pool tidak valid.' };
  }
  const parsed = parsePoolForm(formData, en, { requireSlug: false });
  if ('error' in parsed) return { ok: false, message: parsed.error };
  const { values } = parsed;

  try {
    const [updated] = await db
      .update(s.modelPools)
      .set({ ...values, updatedAt: new Date(), updatedBy: admin.id })
      .where(eq(s.modelPools.id, id))
      .returning({ id: s.modelPools.id, slug: s.modelPools.slug, displayName: s.modelPools.displayName });
    if (!updated) {
      return { ok: false, message: en ? 'Pool not found.' : 'Pool tidak ditemukan.' };
    }
    await audit(admin.id, 'update_pool', 'model_pool', id, values);
    revalidatePoolViews();
    return {
      ok: true,
      message: en
        ? `Pool "${updated.displayName}" (${updated.slug}) updated. ${API_PICKUP_EN}`
        : `Pool "${updated.displayName}" (${updated.slug}) berhasil diperbarui. ${API_PICKUP_ID}`,
    };
  } catch (err) {
    const pgCode = extractPgCode(err);
    console.error('[updatePool] failed:', { pgCode, id, err });
    return {
      ok: false,
      message: en
        ? `Failed to update pool. Check server logs for details. (kode: ${pgCode ?? 'unexpected'})`
        : `Gagal memperbarui pool. Periksa log server untuk detail. (kode: ${pgCode ?? 'unexpected'})`,
    };
  }
}

async function setPoolStatus(formData: FormData, nextStatus: 'active' | 'inactive'): Promise<AdminActionResult> {
  const admin = await requireAdminPerm('catalog:write');
  const en = (await getServerTranslation()).locale === 'en';
  const id = String(formData.get('id') ?? '').trim();
  if (!isUuid(id)) {
    return { ok: false, message: en ? 'Invalid pool ID.' : 'ID pool tidak valid.' };
  }
  const [updated] = await db
    .update(s.modelPools)
    .set({ status: nextStatus, updatedAt: new Date(), updatedBy: admin.id })
    .where(eq(s.modelPools.id, id))
    .returning({ id: s.modelPools.id, slug: s.modelPools.slug, displayName: s.modelPools.displayName });
  if (!updated) {
    return { ok: false, message: en ? 'Pool not found.' : 'Pool tidak ditemukan.' };
  }
  await audit(admin.id, `${nextStatus === 'active' ? 'activate' : 'deactivate'}_pool`, 'model_pool', id, {
    slug: updated.slug,
    displayName: updated.displayName,
    status: nextStatus,
  });
  revalidatePoolViews();
  return {
    ok: true,
    message:
      nextStatus === 'active'
        ? en
          ? `Pool "${updated.displayName}" activated. ${API_PICKUP_EN}`
          : `Pool "${updated.displayName}" diaktifkan. ${API_PICKUP_ID}`
        : en
          ? `Pool "${updated.displayName}" deactivated. ${API_PICKUP_EN}`
          : `Pool "${updated.displayName}" dinonaktifkan. ${API_PICKUP_ID}`,
  };
}

export async function activatePool(formData: FormData): Promise<AdminActionResult> {
  return setPoolStatus(formData, 'active');
}

export async function deactivatePool(formData: FormData): Promise<AdminActionResult> {
  return setPoolStatus(formData, 'inactive');
}

export async function deletePool(formData: FormData): Promise<AdminActionResult> {
  const admin = await requireAdminPerm('catalog:write');
  const en = (await getServerTranslation()).locale === 'en';
  const id = String(formData.get('id') ?? '').trim();
  if (!isUuid(id)) {
    return { ok: false, message: en ? 'Invalid pool ID.' : 'ID pool tidak valid.' };
  }
  const [pool] = await db
    .select({ id: s.modelPools.id, slug: s.modelPools.slug, displayName: s.modelPools.displayName })
    .from(s.modelPools)
    .where(eq(s.modelPools.id, id))
    .limit(1);
  if (!pool) {
    return { ok: false, message: en ? 'Pool not found.' : 'Pool tidak ditemukan.' };
  }
  const membersRefusal = (count: number) =>
    poolDeleteMemberRefusalMessage(en, pool.displayName, count);
  try {
    const outcome = await withTransaction(async (tx) => {
      const [members] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(s.models)
        .where(eq(s.models.poolId, id));
      const memberCount = members?.count ?? 0;
      if (memberCount > 0) return { kind: 'members' as const, count: memberCount };
      const deleted = await tx
        .delete(s.modelPools)
        .where(eq(s.modelPools.id, id))
        .returning({ id: s.modelPools.id });
      if (deleted.length === 0) return { kind: 'not_found' as const };
      return { kind: 'deleted' as const };
    });
    if (outcome.kind === 'members') {
      return { ok: false, message: membersRefusal(outcome.count) };
    }
    if (outcome.kind === 'not_found') {
      return { ok: false, message: en ? 'Pool not found.' : 'Pool tidak ditemukan.' };
    }
  } catch (err) {
    if (isPgForeignKeyViolation(err)) {
      let currentCount = 1;
      try {
        const [latest] = await db
          .select({ count: sql<number>`count(*)::int` })
          .from(s.models)
          .where(eq(s.models.poolId, id));
        currentCount = latest?.count ?? 0;
      } catch {
        // Keep the generic count fallback; the refusal message still maps the FK race.
      }
      return { ok: false, message: membersRefusal(Math.max(currentCount, 1)) };
    }
    console.error('[deletePool] failed:', { id, err });
    return {
      ok: false,
      message: en
        ? 'Failed to delete pool. Check server logs for details.'
        : 'Gagal menghapus pool. Periksa log server untuk detail.',
    };
  }
  await audit(admin.id, 'delete_pool', 'model_pool', id, { slug: pool.slug, displayName: pool.displayName });
  revalidatePoolViews();
  return {
    ok: true,
    message: en
      ? `Pool "${pool.displayName}" deleted. ${API_PICKUP_EN}`
      : `Pool "${pool.displayName}" berhasil dihapus. ${API_PICKUP_ID}`,
  };
}

/** Stored keys of a provider, decrypted. An env reference holds no stored keys. */
async function storedProviderKeys(providerId: string): Promise<string[]> {
  const { resolveProviderCredentials } = await import('@morphic/shared/provider-crypto');
  const [row] = await db
    .select({ encrypted: s.providers.encryptedCredentials })
    .from(s.providers)
    .where(eq(s.providers.id, providerId))
    .limit(1);
  return row?.encrypted ? resolveProviderCredentials(row.encrypted, null) : [];
}

/**
 * Create or update a provider. `credential` holds new API keys, one per line; they are added to the
 * keys already stored (remove one with removeProviderKey), so editing never drops a key by accident.
 */
export async function saveProvider(formData: FormData) {
  const admin = await requireAdminPerm('catalog:write');
  const { encryptProviderKeys, parseProviderKeys } = await import('@morphic/shared/provider-crypto');
  const id = String(formData.get('id') || '');
  const newKeys = parseProviderKeys(String(formData.get('credential') || ''));
  const values = {
    name: String(formData.get('name')).trim().toLowerCase(),
    baseUrl: String(formData.get('baseUrl')).trim(),
    status: String(formData.get('status') || 'active') as 'active' | 'disabled',
  };

  if (!values.name || !values.baseUrl) {
    throw new Error('Name and Base URL are required');
  }

  // If id is not specified, an existing provider with the same name is updated instead of duplicated.
  const targetId =
    id ||
    (await db.select({ id: s.providers.id }).from(s.providers).where(eq(s.providers.name, values.name)).limit(1))[0]?.id;

  if (targetId) {
    const update: Record<string, unknown> = { ...values };
    if (newKeys.length) {
      update.encryptedCredentials = encryptProviderKeys([...(await storedProviderKeys(targetId)), ...newKeys]);
      update.credentialReference = null;
    }
    await db.update(s.providers).set(update).where(eq(s.providers.id, targetId));
    await audit(admin.id, 'update', 'provider', targetId, { ...values, keysAdded: newKeys.length });
  } else {
    const [p] = await db
      .insert(s.providers)
      .values({ ...values, encryptedCredentials: encryptProviderKeys(newKeys) })
      .returning();
    await audit(admin.id, 'create', 'provider', p!.id, { ...values, keysAdded: newKeys.length });
  }
  revalidatePath('/admin/providers');
  invalidateCatalog();
}

/** Remove one stored key, named by its id (providerKeyId) rather than its position. */
export async function removeProviderKey(formData: FormData) {
  const admin = await requireAdminPerm('catalog:write');
  const { encryptProviderKeys, providerKeyId } = await import('@morphic/shared/provider-crypto');
  const id = String(formData.get('id') || '');
  const keyId = String(formData.get('keyId') || '');
  if (!id || !keyId) throw new Error('Invalid key');
  const keys = await storedProviderKeys(id);
  const rest = keys.filter((key) => providerKeyId(key) !== keyId);
  if (rest.length === keys.length) throw new Error('Key not found; reload the page');
  await db.update(s.providers).set({ encryptedCredentials: encryptProviderKeys(rest) }).where(eq(s.providers.id, id));
  await audit(admin.id, 'update', 'provider', id, { keyRemoved: keyId, keysLeft: rest.length });
  revalidatePath('/admin/providers');
  invalidateCatalog();
}

async function loadCatalog(baseUrl: string, credential: string | null): Promise<CatalogResult> {
  const fetchedAt = new Date().toISOString();
  const fail = (error: string): CatalogResult => ({ ok: false, error, models: [], fetchedAt });
  if (!/^https?:\/\//i.test(baseUrl)) return fail('Base URL harus diawali http:// atau https://');
  const url = `${baseUrl.replace(/\/$/, '')}/models`;

  let res: Response;
  try {
    res = await fetch(url, {
      headers: credential ? { Authorization: `Bearer ${credential}` } : {},
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e) {
    const cause = (e as { cause?: { code?: string } }).cause?.code;
    if (e instanceof Error && e.name === 'TimeoutError') return fail(`${url} tidak membalas dalam 10 detik.`);
    return fail(`Tidak bisa terhubung ke ${new URL(url).host}${cause ? ` (${cause})` : ''}. Cek Base URL.`);
  }
  if (res.status === 401 || res.status === 403) {
    return fail(credential ? `API key ditolak (HTTP ${res.status}). Ganti key lewat Edit.` : 'Belum ada API key. Isi lewat Edit.');
  }
  if (res.status === 404) return fail(`${url} tidak ditemukan (404). Base URL harus endpoint OpenAI-compatible, biasanya diakhiri /v1.`);
  if (!res.ok) return fail(`HTTP ${res.status} dari ${url}.`);
  if (!res.headers.get('content-type')?.includes('json')) {
    return fail(`${url} tidak membalas JSON. Base URL ini bukan endpoint OpenAI-compatible.`);
  }
  try {
    const models = normalizeCatalog(await res.json());
    return models.length ? { ok: true, models, fetchedAt } : fail('Provider tidak mengembalikan model.');
  } catch {
    return fail(`${url} membalas JSON yang tidak valid.`);
  }
}

// Per-server-instance cache so opening the page doesn't re-hit every provider.
// Keyed on URL + stored credential, so editing either invalidates the entry.
// Stale-while-revalidate: past the TTL the old result is served and refreshed in the background,
// so only the very first load ever waits on upstreams.
const CATALOG_TTL_MS = 5 * 60_000;
const catalogCache = new Map<string, { at: number; result: CatalogResult }>();
const inflight = new Map<string, Promise<CatalogResult>>();

function refreshCatalog(key: string, baseUrl: string, credential: string | null): Promise<CatalogResult> {
  let p = inflight.get(key);
  if (!p) {
    p = loadCatalog(baseUrl, credential)
      .then((result) => {
        catalogCache.set(key, { at: Date.now(), result });
        return result;
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  return p;
}

/** Live model + price list for every saved provider, fetched in parallel. `fresh` skips the cache. */
export async function fetchAllProviderCatalogs(fresh = false): Promise<Record<string, CatalogResult>> {
  await requireAdminPerm('catalog:read');
  const { resolveProviderCredential } = await import('@morphic/shared/provider-crypto');
  const providers = await db
    .select({
      id: s.providers.id,
      name: s.providers.name,
      baseUrl: s.providers.baseUrl,
      encryptedCredentials: s.providers.encryptedCredentials,
      credentialReference: s.providers.credentialReference,
    })
    .from(s.providers);
  const entries = await Promise.all(
    providers.map(async (p) => {
      const key = `${p.id}|${p.baseUrl}|${p.encryptedCredentials ?? p.credentialReference ?? ''}`;
      let credential: string | null = null;
      try {
        credential = resolveProviderCredential(p.encryptedCredentials, p.credentialReference);
      } catch {
        return [p.name, { ok: false, error: 'Key tersimpan tidak bisa didekripsi. Isi ulang lewat Edit.', models: [], fetchedAt: new Date().toISOString() }] as const;
      }
      const hit = catalogCache.get(key);
      if (!fresh && hit) {
        if (Date.now() - hit.at >= CATALOG_TTL_MS) void refreshCatalog(key, p.baseUrl, credential);
        return [p.name, hit.result] as const;
      }
      return [p.name, await refreshCatalog(key, p.baseUrl, credential)] as const;
    }),
  );
  return Object.fromEntries(entries);
}

/**
 * Model list for the add/edit form, using the typed base URL/key. Never cached.
 * The saved key is only ever sent to the saved base URL.
 */
export async function fetchProviderCatalog(input: {
  providerId?: string;
  baseUrl?: string;
  credential?: string;
}): Promise<CatalogResult> {
  await requireAdminPerm('catalog:read');
  let baseUrl = input.baseUrl?.trim() ?? '';
  let credential = input.credential?.trim() || null;
  if (input.providerId) {
    const [p] = await db
      .select({
        baseUrl: s.providers.baseUrl,
        encryptedCredentials: s.providers.encryptedCredentials,
        credentialReference: s.providers.credentialReference,
      })
      .from(s.providers)
      .where(eq(s.providers.id, input.providerId))
      .limit(1);
    if (p) {
      baseUrl ||= p.baseUrl;
      if (!credential && baseUrl.replace(/\/$/, '') === p.baseUrl.replace(/\/$/, '')) {
        const { resolveProviderCredential } = await import('@morphic/shared/provider-crypto');
        credential = resolveProviderCredential(p.encryptedCredentials, p.credentialReference);
      }
    }
  }
  return loadCatalog(baseUrl, credential);
}

export async function getProviderDeletePreview(
  providerId: string,
): Promise<{ ok: true; preview: ProviderDeletePreview } | { ok: false; message: string }> {
  await requireAdminPerm('catalog:write');
  const en = (await getServerTranslation()).locale === 'en';
  if (!isUuid(providerId)) {
    return { ok: false, message: en ? 'Provider not found.' : 'Provider tidak ditemukan.' };
  }
  const preview = await previewProviderDelete(providerId);
  if (!preview) {
    return { ok: false, message: en ? 'Provider not found.' : 'Provider tidak ditemukan.' };
  }
  return { ok: true, preview };
}

function parseProviderModelActions(raw: string): Record<string, ProviderModelAction> | null {
  if (!raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const out: Record<string, ProviderModelAction> = {};
    for (const [modelId, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (!isUuid(modelId) || !val || typeof val !== 'object') return null;
      const rec = val as Record<string, unknown>;
      if (rec.action === 'reassign') {
        if (typeof rec.targetProviderId !== 'string' || !isUuid(rec.targetProviderId)) return null;
        out[modelId] = { action: 'reassign', targetProviderId: rec.targetProviderId };
      } else if (rec.action === 'delete') {
        out[modelId] = {
          action: 'delete',
          deactivatePackages: rec.deactivatePackages === true,
          deactivateRedeemCodes: rec.deactivateRedeemCodes === true,
        };
      } else {
        return null;
      }
    }
    return out;
  } catch {
    return null;
  }
}

export async function deleteProvider(
  formData: FormData,
): Promise<{ deleted: boolean; message: string; reason?: string; preview?: ProviderDeletePreview }> {
  const admin = await requireAdminPerm('catalog:write');
  const en = (await getServerTranslation()).locale === 'en';
  const id = String(formData.get('id') || '').trim();
  if (!isUuid(id)) {
    return { deleted: false, message: en ? 'Provider not found.' : 'Provider tidak ditemukan.' };
  }

  const modelActions = parseProviderModelActions(String(formData.get('modelActions') || ''));
  if (!modelActions) {
    return {
      deleted: false,
      message: en ? 'Invalid model action selection.' : 'Pilihan aksi untuk model tidak valid.',
    };
  }

  const result = await deleteProviderSafe(id, { modelActions });
  if (!result.ok) {
    if (result.reason === 'not_found') {
      return {
        deleted: false,
        reason: result.reason,
        message: en ? 'Provider not found.' : 'Provider tidak ditemukan.',
      };
    }
    const modelLabel = result.publicModelId || result.modelId || '';
    if (result.reason === 'missing_model_action') {
      return {
        deleted: false,
        reason: result.reason,
        preview: result.preview,
        message: en
          ? `Choose whether to move or delete primary model "${modelLabel}" before deleting this provider.`
          : `Pilih apakah model utama "${modelLabel}" dipindahkan atau dihapus sebelum menghapus provider ini.`,
      };
    }
    if (result.reason === 'invalid_reassign_target') {
      return {
        deleted: false,
        reason: result.reason,
        preview: result.preview,
        message: en
          ? `Selected target provider for "${modelLabel}" is not an available pool entry.`
          : `Provider tujuan untuk "${modelLabel}" tidak ada di pool model tersebut.`,
      };
    }
    if (result.reason === 'blocked') {
      const targetPreview = result.preview?.primaryModels.find((pm) => pm.model.id === result.modelId)?.deletePreview;
      const blockers = targetPreview ? formatModelBlockers(targetPreview.blockers, en) : [];
      return {
        deleted: false,
        reason: result.reason,
        preview: result.preview,
        message: en
          ? `Model "${modelLabel}" can't be deleted yet${blockers.length ? `: ${blockers.join('; ')}` : ''}. Move it to another pool provider or deactivate it instead.`
          : `Model "${modelLabel}" belum bisa dihapus${blockers.length ? `: ${blockers.join('; ')}` : ''}. Pindahkan ke provider pool lain atau nonaktifkan modelnya.`,
      };
    }
    return {
      deleted: false,
      reason: result.reason,
      preview: result.preview,
      message: en
        ? `Confirm required actions before deleting model "${modelLabel}": ${formatMissingConsents(result.missingConsents, en)}.`
        : `Setujui tindakan wajib sebelum menghapus model "${modelLabel}": ${formatMissingConsents(result.missingConsents, en)}.`,
    };
  }

  await audit(admin.id, 'delete', 'provider', id, {
    name: result.deletedProvider.name,
    deletedPoolEntryCount: result.deletedPoolEntryCount,
    reassignedModels: result.reassignedModels,
    deletedModels: result.deletedModels,
  });

  revalidatePath('/admin/providers');
  revalidatePath('/admin/models');
  revalidatePath('/dashboard/models');
  if (result.deletedModels.some((m) => m.deactivatedPackageIds.length > 0)) {
    revalidatePath('/admin/packages');
    revalidatePath('/dashboard/billing');
  }
  if (result.deletedModels.some((m) => m.deactivatedRedeemCodeIds.length > 0)) {
    revalidatePath('/admin/codes');
  }
  invalidateCatalog();
  return {
    deleted: true,
    message: en
      ? `Provider "${result.deletedProvider.name}" deleted.`
      : `Provider "${result.deletedProvider.name}" berhasil dihapus.`,
  };
}

export async function toggleProviderStatus(formData: FormData) {
  const admin = await requireAdminPerm('catalog:write');
  const id = String(formData.get('id') || '');
  if (!id) return;

  const [target] = await db
    .select({ id: s.providers.id, status: s.providers.status })
    .from(s.providers)
    .where(eq(s.providers.id, id))
    .limit(1);

  if (!target) return;

  const newStatus = target.status === 'active' ? 'disabled' : 'active';
  await db.update(s.providers).set({ status: newStatus }).where(eq(s.providers.id, id));
  await audit(admin.id, 'update_status', 'provider', id, { previousStatus: target.status, newStatus });

  revalidatePath('/admin/providers');
  revalidatePath('/admin/models');
  invalidateCatalog();
}
type PackageResult = { ok: boolean; message: string };


/** Create (no id) or edit (id) a package. Currency is left as stored; prices are in that currency's minor unit. */
export async function savePackage(formData: FormData): Promise<PackageResult> {
  const admin = await requireAdminPerm('finance:write');
  const en = (await getServerTranslation()).locale === 'en';
  const id = String(formData.get('id') || '');
  const parsed = parsePackageForm(formData, en);
  if ('error' in parsed) return { ok: false, message: parsed.error! };
  const values = parsed.values;
  if (values.kind === 'unlimited') {
    const [m] = await db
      .select({ name: s.models.displayName, out: s.models.outputCreditsPer1m })
      .from(s.models)
      .where(eq(s.models.id, values.modelId!))
      .limit(1);
    if (!m) return { ok: false, message: en ? 'Model not found.' : 'Model tidak ditemukan.' };
    if (multiplier(m.out) > UNLIMITED_MAX_OUTPUT_MULTIPLIER) {
      const x = `${multiplier(m.out).toFixed(0)}x`;
      return {
        ok: false,
        message: en
          ? `${m.name} costs ${x} on output; unlimited passes are limited to ${UNLIMITED_MAX_OUTPUT_MULTIPLIER}x models.`
          : `${m.name} output-nya ${x}; paket unlimited hanya untuk model maksimal ${UNLIMITED_MAX_OUTPUT_MULTIPLIER}x.`,
      };
    }
  }
  try {
    if (id) {
      const [p] = await db
        .update(s.packages)
        .set({ ...values, updatedAt: new Date() })
        .where(eq(s.packages.id, id))
        .returning({ id: s.packages.id });
      if (!p) return { ok: false, message: en ? 'Package not found.' : 'Paket tidak ditemukan.' };
      await audit(admin.id, 'update', 'package', id, values);
    } else {
      const [p] = await db.insert(s.packages).values(values).returning();
      await audit(admin.id, 'create', 'package', p!.id, values);
    }
  } catch (e) {
    if ((e as { cause?: { code?: string } }).cause?.code === '23505') {
      return { ok: false, message: en ? `A package named "${values.name}" already exists.` : `Nama paket "${values.name}" sudah dipakai.` };
    }
    throw e;
  }
  revalidatePath('/admin/packages');
  revalidatePath('/dashboard/billing');
  const verb = id ? (en ? 'updated' : 'diperbarui') : en ? 'created' : 'dibuat';
  return { ok: true, message: en ? `Package "${values.name}" ${verb}.` : `Paket "${values.name}" ${verb}.` };
}

/**
 * Hard delete. Refused while the package is still in flight: a pending payment would lose its
 * package (FK set null) and settle as plain credits instead of the pass that was bought, and an
 * active redeem code pointing at it would hand out the wrong reward. Entitlements already granted
 * keep working; they carry their own allowance, model and expiry.
 */
export async function deletePackage(formData: FormData): Promise<PackageResult> {
  const admin = await requireAdminPerm('finance:write');
  const en = (await getServerTranslation()).locale === 'en';
  const id = String(formData.get('id') || '');
  const [pkg] = id ? await db.select({ id: s.packages.id, name: s.packages.name }).from(s.packages).where(eq(s.packages.id, id)).limit(1) : [];
  if (!pkg) return { ok: false, message: en ? 'Package not found.' : 'Paket tidak ditemukan.' };

  const [[pending], [codes]] = await Promise.all([
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(s.payments)
      .where(and(eq(s.payments.packageId, id), sql`${s.payments.status} in ('pending', 'capturing', 'pending_paypal')`)),
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(s.redeemCodes)
      .where(
        and(
          eq(s.redeemCodes.packageId, id),
          eq(s.redeemCodes.active, true),
          sql`(${s.redeemCodes.expiresAt} is null or ${s.redeemCodes.expiresAt} > now())`,
        ),
      ),
  ]);
  const blockers = [
    pending!.n > 0 && (en ? `${pending!.n} payment(s) still pending` : `${pending!.n} pembayaran masih pending`),
    codes!.n > 0 &&
      (en
        ? `${codes!.n} active redeem code(s) still give this package (disable them under Redeem Codes)`
        : `${codes!.n} kode redeem aktif masih memberi paket ini (nonaktifkan di menu Redeem Codes)`),
  ].filter(Boolean);
  if (blockers.length) {
    return {
      ok: false,
      message: en
        ? `"${pkg.name}" can't be deleted yet: ${blockers.join('; ')}. To hide it from users now, edit it and set status Inactive.`
        : `"${pkg.name}" belum bisa dihapus: ${blockers.join('; ')}. Untuk menyembunyikannya dari user sekarang, edit dan set status Inactive.`,
    };
  }

  await db.delete(s.packages).where(eq(s.packages.id, id));
  await audit(admin.id, 'delete', 'package', id, { name: pkg.name });
  revalidatePath('/admin/packages');
  revalidatePath('/dashboard/billing');
  return { ok: true, message: en ? `Package "${pkg.name}" deleted.` : `Paket "${pkg.name}" dihapus.` };
}

export type GenerateCodesState = { ok: boolean; message: string; codes: string[] };

const intOrNull = (v: FormDataEntryValue | null) => {
  const str = String(v ?? '').trim();
  if (!str) return null;
  const n = Number(str);
  return Number.isSafeInteger(n) ? n : NaN;
};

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

/** Rebuild one user's cached balance from the ledger (the source of truth). */
export async function reconcileUserBalance(formData: FormData): Promise<AdminActionResult> {
  const admin = await requireAdminPerm('finance:write');
  const en = (await getServerTranslation()).locale === 'en';
  const userId = String(formData.get('userId') || '').trim();
  if (!isUuid(userId)) {
    return { ok: false, message: en ? 'Invalid user ID.' : 'ID pengguna tidak valid.' };
  }
  const [user] = await db
    .select({ id: s.users.id, email: s.users.email })
    .from(s.users)
    .where(eq(s.users.id, userId))
    .limit(1);
  if (!user) {
    return { ok: false, message: en ? 'User not found.' : 'Pengguna tidak ditemukan.' };
  }
  const before = await getBalance(userId);
  const after = await reconcileBalance(userId);
  await audit(admin.id, 'reconcile', 'balance', userId, { before, after });
  invalidate('admin:alerts');
  revalidatePath('/admin/alerts');
  return {
    ok: true,
    message: formatReconcileMessage({ email: user.email, before, after, en }),
  };
}

/** Release every reservation past its expiry, returning the held credits. Same path as the API's sweep. */
export async function releaseStuckReservations(): Promise<AdminActionResult> {
  const admin = await requireAdminPerm('finance:write');
  const en = (await getServerTranslation()).locale === 'en';
  const released = await sweepExpiredReservations();
  await audit(admin.id, 'release_stuck', 'reservation', null, { released });
  invalidate('admin:alerts');
  revalidatePath('/admin/alerts');
  return {
    ok: true,
    message: formatReleaseStuckMessage(released, en),
  };
}

/** Changelog entry for the dashboard notification drawer. Links must be site paths or http(s). */
export async function createAnnouncement(formData: FormData): Promise<AdminActionResult> {
  const admin = await requireAdminPerm('announcements:write');
  const en = (await getServerTranslation()).locale === 'en';
  const parsed = parseAnnouncementInput(
    String(formData.get('title') ?? ''),
    String(formData.get('body') ?? ''),
    String(formData.get('linkUrl') ?? ''),
    en,
  );
  if (!parsed.ok) return parsed;
  const [row] = await db
    .insert(s.announcements)
    .values({ title: parsed.title, body: parsed.body, linkUrl: parsed.linkUrl, createdBy: admin.id })
    .returning({ id: s.announcements.id });
  await audit(admin.id, 'create_announcement', 'announcement', row!.id, { title: parsed.title });
  revalidatePath('/admin/announcements');
  revalidatePath('/dashboard', 'layout');
  return {
    ok: true,
    message: en
      ? `Announcement "${parsed.title}" published.`
      : `Pengumuman "${parsed.title}" berhasil diterbitkan.`,
  };
}

// ── App settings: IDR/USD rate ───────────────────────────────────────────────

export interface RatePreviewRow {
  kind: 'model' | 'pool_entry';
  id: string;
  label: string;
  field: 'input' | 'output' | 'cached';
  oldValue: number;
  newValue: number;
}

export type RatePreviewResult =
  | {
      ok: true;
      currentIdrPerUsd: number;
      currentCostFxRate: number;
      newRate: number;
      rows: RatePreviewRow[];
    }
  | { ok: false; message: string };

/** Read-only preview of every stored provider cost field the rate update would change. */
export async function previewIdrPerUsd(formData: FormData): Promise<RatePreviewResult> {
  await requireAdminPerm('finance:read');
  const en = (await getServerTranslation()).locale === 'en';
  const raw = String(formData.get('idrPerUsd') ?? formData.get('rate') ?? '').trim();
  const newRate = parseIdrPerUsdInput(raw);
  if (newRate === null) {
    return {
      ok: false,
      message: en
        ? `IDR/USD rate must be a whole number between ${IDR_PER_USD_MIN.toLocaleString('en-US')} and ${IDR_PER_USD_MAX.toLocaleString('en-US')}.`
        : `Kurs IDR/USD harus berupa bilangan bulat antara ${IDR_PER_USD_MIN.toLocaleString('id-ID')} dan ${IDR_PER_USD_MAX.toLocaleString('id-ID')}.`,
    };
  }

  const [rateRows, modelRows, entryRows] = await Promise.all([
    db
      .select({ key: s.appSettings.key, value: s.appSettings.value })
      .from(s.appSettings)
      .where(inArray(s.appSettings.key, ['idr_per_usd', 'cost_fx_rate'])),
    db
      .select({
        id: s.models.id,
        publicModelId: s.models.publicModelId,
        input: s.models.providerCostInputPer1m,
        output: s.models.providerCostOutputPer1m,
        cached: s.models.providerCostCachedInputPer1m,
      })
      .from(s.models),
    db
      .select({
        id: s.modelProviderPool.id,
        publicModelId: s.models.publicModelId,
        providerName: s.providers.name,
        input: s.modelProviderPool.costInputPer1m,
        output: s.modelProviderPool.costOutputPer1m,
        cached: s.modelProviderPool.costCachedInputPer1m,
      })
      .from(s.modelProviderPool)
      .innerJoin(s.models, eq(s.modelProviderPool.modelId, s.models.id))
      .innerJoin(s.providers, eq(s.modelProviderPool.providerId, s.providers.id)),
  ]);

  const byKey = new Map(rateRows.map((row) => [row.key, row.value]));
  const currentIdrPerUsd = parseStoredRate(byKey.get('idr_per_usd'), IDR_PER_USD);
  const currentCostFxRate = parseStoredRate(byKey.get('cost_fx_rate'), IDR_PER_USD);
  const rows: RatePreviewRow[] = [];

  const costFields = ['input', 'output', 'cached'] as const;
  for (const row of modelRows) {
    const label = `Model ${row.publicModelId}`;
    const next = rescaleStoredCosts(row, newRate, currentCostFxRate);
    for (const field of costFields) {
      const oldValue = row[field];
      const newValue = next[field];
      if (oldValue !== null && newValue !== null && newValue !== oldValue) {
        rows.push({ kind: 'model', id: row.id, label, field, oldValue, newValue });
      }
    }
  }
  for (const row of entryRows) {
    const label = `Pool entry ${row.publicModelId} (${row.providerName})`;
    const next = rescaleStoredCosts(row, newRate, currentCostFxRate);
    for (const field of costFields) {
      const oldValue = row[field];
      const newValue = next[field];
      if (oldValue !== null && newValue !== null && newValue !== oldValue) {
        rows.push({ kind: 'pool_entry', id: row.id, label, field, oldValue, newValue });
      }
    }
  }
  rows.sort((a, b) => a.label.localeCompare(b.label) || a.field.localeCompare(b.field));
  return { ok: true, currentIdrPerUsd, currentCostFxRate, newRate, rows };
}

/**
 * Change the global IDR/USD rate and rescale every stored provider cost column in one transaction.
 * Reads `cost_fx_rate`, writes both `idr_per_usd` and `cost_fx_rate`, and logs an audit row.
 * Saving the same value twice is a no-op (no rescale, no audit row).
 */
export async function updateIdrPerUsd(formData: FormData): Promise<AdminActionResult> {
  const admin = await requireAdminPerm('finance:write');
  const en = (await getServerTranslation()).locale === 'en';
  const raw = String(formData.get('idrPerUsd') ?? formData.get('rate') ?? '').trim();
  const newRate = parseIdrPerUsdInput(raw);
  if (newRate === null) {
    return {
      ok: false,
      message: en
        ? `IDR/USD rate must be a whole number between ${IDR_PER_USD_MIN.toLocaleString('en-US')} and ${IDR_PER_USD_MAX.toLocaleString('en-US')}.`
        : `Kurs IDR/USD harus berupa bilangan bulat antara ${IDR_PER_USD_MIN.toLocaleString('id-ID')} dan ${IDR_PER_USD_MAX.toLocaleString('id-ID')}.`,
    };
  }

  const result = await withTransaction(async (tx) => {
    const rows = await tx
      .select({ key: s.appSettings.key, value: s.appSettings.value })
      .from(s.appSettings)
      .where(inArray(s.appSettings.key, ['idr_per_usd', 'cost_fx_rate']))
      .orderBy(s.appSettings.key)
      .for('update');
    const byKey = new Map<string, unknown>(
      rows.map((row: { key: string; value: unknown }) => [row.key, row.value]),
    );
    const currentRate = parseStoredRate(byKey.get('idr_per_usd'), IDR_PER_USD);
    const currentCostFx = parseStoredRate(byKey.get('cost_fx_rate'), IDR_PER_USD);
    if (isSameRateUpdate(currentRate, currentCostFx, newRate)) {
      return { noop: true as const, previousRate: currentRate, rescaled: 0 };
    }

    let rescaled = 0;
    const rescaledAt = new Date();
    const modelRows = await tx
      .select({
        id: s.models.id,
        input: s.models.providerCostInputPer1m,
        output: s.models.providerCostOutputPer1m,
        cached: s.models.providerCostCachedInputPer1m,
      })
      .from(s.models);
    for (const row of modelRows) {
      if (row.input === null && row.output === null && row.cached === null) continue;
      const next = rescaleStoredCosts(row, newRate, currentCostFx);
      await tx
        .update(s.models)
        .set({
          providerCostInputPer1m: next.input,
          providerCostOutputPer1m: next.output,
          providerCostCachedInputPer1m: next.cached,
          updatedAt: rescaledAt,
        })
        .where(eq(s.models.id, row.id));
      rescaled += next.changedFields;
    }

    const poolRows = await tx
      .select({
        id: s.modelProviderPool.id,
        input: s.modelProviderPool.costInputPer1m,
        output: s.modelProviderPool.costOutputPer1m,
        cached: s.modelProviderPool.costCachedInputPer1m,
      })
      .from(s.modelProviderPool);
    for (const row of poolRows) {
      if (row.input === null && row.output === null && row.cached === null) continue;
      const next = rescaleStoredCosts(row, newRate, currentCostFx);
      await tx
        .update(s.modelProviderPool)
        .set({
          costInputPer1m: next.input,
          costOutputPer1m: next.output,
          costCachedInputPer1m: next.cached,
          updatedAt: rescaledAt,
        })
        .where(eq(s.modelProviderPool.id, row.id));
      rescaled += next.changedFields;
    }

    const nowDate = new Date();
    for (const key of ['idr_per_usd', 'cost_fx_rate'] as const) {
      await tx
        .insert(s.appSettings)
        .values({ key, value: newRate, updatedBy: admin.id, updatedAt: nowDate })
        .onConflictDoUpdate({
          target: s.appSettings.key,
          set: { value: newRate, updatedBy: admin.id, updatedAt: nowDate },
        });
    }

    await tx.insert(s.adminAuditLog).values({
      adminId: admin.id,
      action: 'update_idr_per_usd',
      entity: 'app_setting',
      entityId: 'idr_per_usd',
      detail: {
        previousRate: currentRate,
        previousCostFxRate: currentCostFx,
        newRate,
        rescaledCostFields: rescaled,
      },
    });

    return { noop: false as const, previousRate: currentRate, rescaled };
  });

  if (result.noop) {
    return {
      ok: true,
      message: en
        ? `IDR/USD rate is already Rp ${newRate.toLocaleString('en-US')}/USD; nothing was changed.`
        : `Kurs IDR/USD sudah Rp ${newRate.toLocaleString('id-ID')}/USD; tidak ada yang diubah.`,
    };
  }

  invalidateIdrPerUsdCache();
  invalidate('admin:');
  revalidatePath('/');
  revalidatePath('/pricing');
  revalidatePath('/dashboard', 'layout');
  revalidatePath('/admin', 'layout');
  revalidatePath('/admin/pools');
  return {
    ok: true,
    message: en
      ? `IDR/USD rate updated from Rp ${result.previousRate.toLocaleString('en-US')}/USD to Rp ${newRate.toLocaleString('en-US')}/USD; ${result.rescaled} stored provider cost fields rescaled. Changes apply to the API and checkout within 30 seconds.`
      : `Kurs IDR/USD diperbarui dari Rp ${result.previousRate.toLocaleString('id-ID')}/USD menjadi Rp ${newRate.toLocaleString('id-ID')}/USD; ${result.rescaled} kolom biaya provider tersimpan telah diskalakan ulang. Perubahan berlaku di API dan checkout dalam 30 detik.`,
  };
}

export async function deleteAnnouncement(formData: FormData): Promise<AdminActionResult> {
  const admin = await requireAdminPerm('announcements:write');
  const en = (await getServerTranslation()).locale === 'en';
  const id = String(formData.get('id') ?? '').trim();
  if (!isUuid(id)) {
    return { ok: false, message: en ? 'Invalid announcement ID.' : 'ID pengumuman tidak valid.' };
  }
  const [deleted] = await db
    .delete(s.announcements)
    .where(eq(s.announcements.id, id))
    .returning({ id: s.announcements.id, title: s.announcements.title });
  if (!deleted) {
    return { ok: false, message: en ? 'Announcement not found.' : 'Pengumuman tidak ditemukan.' };
  }
  await audit(admin.id, 'delete_announcement', 'announcement', id, { title: deleted.title });
  revalidatePath('/admin/announcements');
  revalidatePath('/dashboard', 'layout');
  return {
    ok: true,
    message: en
      ? `Announcement "${deleted.title}" deleted.`
      : `Pengumuman "${deleted.title}" berhasil dihapus.`,
  };
}

// ── Abuse Cases Queue (FIX-P2-06 / T-B5-03 / AI-09 Zero-Prompt Auditing) ──────

const VALID_ABUSE_SIGNAL_TYPES = new Set([
  'traffic_spike',
  'high_error_rate',
  'credit_burn_spike',
  'shared_ip_farming',
  'manual',
] as const);
const VALID_ABUSE_SEVERITIES = new Set(['low', 'medium', 'high', 'critical'] as const);
const VALID_ABUSE_STATUSES = new Set(['open', 'investigating', 'resolved', 'dismissed'] as const);

/**
 * Pulls active anomaly signals from `loadAlerts()` (metadata only — zero prompt content)
 * and creates `open` rows in `abuse_cases` for any signal fingerprint that doesn't already
 * have an active (`open` or `investigating`) case.
 */
export async function syncAbuseCasesFromSignals(): Promise<AdminActionResult> {
  const admin = await requireAdminPerm('security:write');
  const en = (await getServerTranslation()).locale === 'en';
  const a = await memo('admin:alerts', ALERTS_TTL_MS, () => loadAlerts());

  type Candidate = {
    userId: string | null;
    apiKeyId: string | null;
    signalType: 'traffic_spike' | 'high_error_rate' | 'credit_burn_spike' | 'shared_ip_farming';
    severity: 'low' | 'medium' | 'high' | 'critical';
    fingerprint: string;
    summary: string;
    metadata: Record<string, unknown>;
  };

  const candidates: Candidate[] = [];

  for (const k of a.spikes) {
    candidates.push({
      userId: k.userId,
      apiKeyId: k.keyId,
      signalType: 'traffic_spike',
      severity: k.lastHour >= 500 ? 'high' : 'medium',
      fingerprint: `spike:${k.keyId}`,
      summary: `Lonjakan trafik key "${k.keyName}" (${k.keyPrefix}…): ${k.lastHour} req/jam vs rata-rata ${Number(k.perHour).toFixed(1)}/jam`,
      metadata: {
        lastHour: k.lastHour,
        usualPerHour: Number(k.perHour),
        keyPrefix: k.keyPrefix,
        keyName: k.keyName,
      },
    });
  }

  for (const k of a.errorKeys) {
    candidates.push({
      userId: k.userId,
      apiKeyId: k.keyId,
      signalType: 'high_error_rate',
      severity: k.errors / Math.max(1, k.requests) >= 0.8 ? 'high' : 'medium',
      fingerprint: `error:${k.keyId}`,
      summary: `Error rate tinggi pada key "${k.keyName}" (${k.keyPrefix}…): ${k.errors}/${k.requests} gagal (${((k.errors / Math.max(1, k.requests)) * 100).toFixed(0)}%)`,
      metadata: {
        errors: k.errors,
        requests: k.requests,
        topError: k.topError ?? 'unknown',
        keyPrefix: k.keyPrefix,
      },
    });
  }

  for (const u of a.burners) {
    candidates.push({
      userId: u.userId,
      apiKeyId: null,
      signalType: 'credit_burn_spike',
      severity: 'high',
      fingerprint: `burn:${u.userId}`,
      summary: `Lonjakan konsumsi kredit 24 jam (${u.requests} request, ${Math.round(u.last24h).toLocaleString('id-ID')} kredit vs rata-rata ${Math.round(Number(u.perDay)).toLocaleString('id-ID')}/hari)`,
      metadata: {
        credits24h: u.last24h,
        usualPerDay: Number(u.perDay),
        requests24h: u.requests,
        balanceNow: u.balance,
      },
    });
  }

  for (const ip of a.sharedIps) {
    candidates.push({
      userId: null,
      apiKeyId: null,
      signalType: 'shared_ip_farming',
      severity: ip.users >= 5 ? 'critical' : 'high',
      fingerprint: `shared_ip:${ip.ip}`,
      summary: `Indikasi multi-akun dari IP ${ip.ip}: ${ip.users} akun berbeda login dalam 30 hari`,
      metadata: {
        ip: ip.ip,
        accountCount: ip.users,
        emails: ip.emails.filter(Boolean),
        agents: ip.agents.filter(Boolean).slice(0, 3),
      },
    });
  }

  if (candidates.length === 0) {
    revalidatePath('/admin/abuse');
    return {
      ok: true,
      message: formatSyncAbuseMessage({ candidates: 0, inserted: 0, en }),
    };
  }

  const existing = await db
    .select({ fingerprint: s.abuseCases.fingerprint })
    .from(s.abuseCases)
    .where(
      and(
        inArray(
          s.abuseCases.fingerprint,
          candidates.map((c) => c.fingerprint),
        ),
        inArray(s.abuseCases.status, ['open', 'investigating']),
      ),
    );
  const activeFingerprints = new Set(existing.map((r) => r.fingerprint));
  const toInsert = candidates.filter((c) => !activeFingerprints.has(c.fingerprint));

  if (toInsert.length > 0) {
    await db.insert(s.abuseCases).values(
      toInsert.map((c) => ({
        userId: c.userId,
        apiKeyId: c.apiKeyId,
        signalType: c.signalType,
        severity: c.severity,
        status: 'open' as const,
        fingerprint: c.fingerprint,
        summary: c.summary,
        metadata: c.metadata,
      })),
    );
    await audit(admin.id, 'sync_abuse_cases', 'abuse_case', null, {
      inserted: toInsert.length,
      fingerprints: toInsert.map((c) => c.fingerprint),
    });
  }

  revalidatePath('/admin/abuse');
  revalidatePath('/admin/alerts');
  return {
    ok: true,
    message: formatSyncAbuseMessage({
      candidates: candidates.length,
      inserted: toInsert.length,
      en,
    }),
  };
}

export async function createAbuseCase(formData: FormData) {
  const admin = await requireAdminPerm('security:write');
  const rawSignal = String(formData.get('signalType') ?? 'manual').trim();
  const rawSeverity = String(formData.get('severity') ?? 'medium').trim();
  const summary = String(formData.get('summary') ?? '').trim().slice(0, 500);
  const userIdRaw = String(formData.get('userId') ?? '').trim();
  const apiKeyIdRaw = String(formData.get('apiKeyId') ?? '').trim();
  const fingerprintRaw = String(formData.get('fingerprint') ?? '').trim();

  if (!summary) return;

  const signalType = VALID_ABUSE_SIGNAL_TYPES.has(rawSignal as any)
    ? (rawSignal as 'traffic_spike' | 'high_error_rate' | 'credit_burn_spike' | 'shared_ip_farming' | 'manual')
    : 'manual';
  const severity = VALID_ABUSE_SEVERITIES.has(rawSeverity as any)
    ? (rawSeverity as 'low' | 'medium' | 'high' | 'critical')
    : 'medium';

  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const userId = uuidRegex.test(userIdRaw) ? userIdRaw : null;
  const apiKeyId = uuidRegex.test(apiKeyIdRaw) ? apiKeyIdRaw : null;
  const fingerprint = fingerprintRaw || `manual:${Date.now()}:${randomCodeSuffix(6)}`;

  const [created] = await db
    .insert(s.abuseCases)
    .values({
      userId,
      apiKeyId,
      signalType,
      severity,
      status: 'open',
      fingerprint,
      summary,
      metadata: { createdByAdminId: admin.id },
    })
    .returning({ id: s.abuseCases.id });

  await audit(admin.id, 'create_abuse_case', 'abuse_case', created!.id, {
    signalType,
    severity,
    userId,
    apiKeyId,
    summary,
  });

  revalidatePath('/admin/abuse');
}

export async function updateAbuseCaseStatus(formData: FormData) {
  const admin = await requireAdminPerm('security:write');
  const id = String(formData.get('id') ?? '').trim();
  const rawStatus = String(formData.get('status') ?? '').trim();
  const resolutionNote = String(formData.get('resolutionNote') ?? '').trim().slice(0, 2000) || null;
  const quickAction = String(formData.get('quickAction') ?? 'none').trim();

  if (!id || !VALID_ABUSE_STATUSES.has(rawStatus as any)) return;
  const status = rawStatus as 'open' | 'investigating' | 'resolved' | 'dismissed';

  const [caseRow] = await db
    .select({
      id: s.abuseCases.id,
      status: s.abuseCases.status,
      userId: s.abuseCases.userId,
      apiKeyId: s.abuseCases.apiKeyId,
    })
    .from(s.abuseCases)
    .where(eq(s.abuseCases.id, id))
    .limit(1);
  if (!caseRow) return;

  const isTerminal = status === 'resolved' || status === 'dismissed';
  const now = new Date();

  await db
    .update(s.abuseCases)
    .set({
      status,
      resolutionNote,
      resolvedBy: isTerminal ? admin.id : null,
      resolvedAt: isTerminal ? now : null,
      updatedAt: now,
    })
    .where(eq(s.abuseCases.id, id));

  let executedQuickAction: string | null = null;

  if (quickAction === 'revoke_key' && caseRow.apiKeyId) {
    await db
      .update(s.apiKeys)
      .set({ status: 'revoked' })
      .where(eq(s.apiKeys.id, caseRow.apiKeyId));
    await audit(admin.id, 'revoke_key', 'api_key', caseRow.apiKeyId, {
      abuseCaseId: id,
    });
    executedQuickAction = 'revoke_key';
    revalidatePath('/admin/api-keys');
  } else if (quickAction === 'suspend_user' && caseRow.userId && caseRow.userId !== admin.id) {
    await db
      .update(s.users)
      .set({ suspended: true, updatedAt: now })
      .where(eq(s.users.id, caseRow.userId));
    await db.delete(s.sessions).where(eq(s.sessions.userId, caseRow.userId));
    await audit(admin.id, 'suspend_user', 'user', caseRow.userId, {
      abuseCaseId: id,
    });
    executedQuickAction = 'suspend_user';
    revalidatePath('/admin/users');
  }

  await audit(admin.id, 'update_abuse_case', 'abuse_case', id, {
    previousStatus: caseRow.status,
    status,
    resolutionNote,
    quickAction: executedQuickAction,
  });

  revalidatePath('/admin/abuse');
}
