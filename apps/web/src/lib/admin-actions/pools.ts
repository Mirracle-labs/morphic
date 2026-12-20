'use server';

import { revalidatePath } from 'next/cache';
import { eq, inArray, sql } from 'drizzle-orm';
import { db, withTransaction, schema as s } from '@morphic/db';
import { invalidate } from '@/lib/memo';
import { invalidateIdrPerUsdCache } from '@/lib/money';
import { isUuid } from '@/lib/model-form';
import { isPgForeignKeyViolation, parsePoolForm, poolDeleteMemberRefusalMessage, poolSlugConflictsWithModel } from '@/lib/pool-form';
import { getServerTranslation } from '@/lib/i18n/server';
import { type AdminActionResult } from '@/lib/admin-action-result';
import { IDR_PER_USD } from '@morphic/shared/credits';
import { IDR_PER_USD_MAX, IDR_PER_USD_MIN, isSameRateUpdate, parseIdrPerUsdInput, parseStoredRate, rescaleStoredCosts } from '@/lib/rate-rescale';
import { audit, extractPgCode, requireAdminPerm, revalidatePoolViews } from './shared';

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

  if (values.slug !== undefined) {
    const modelRows = await db.select({ publicModelId: s.models.publicModelId }).from(s.models);
    const conflict = poolSlugConflictsWithModel(
      values.slug,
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
  }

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
