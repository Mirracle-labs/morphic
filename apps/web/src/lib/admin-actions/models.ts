'use server';

import { revalidatePath } from 'next/cache';
import { and, eq } from 'drizzle-orm';
import { db, schema as s } from '@morphic/db';
import { previewModelDelete, deleteModelSafe, type ModelDeletePreview } from '@morphic/db/catalog-delete';
import { findPoolSlugConflict, isUuid, parseModelForm, poolSlugConflictMessage } from '@/lib/model-form';
import { parseOptionalPgInt4Input } from '@/lib/pool-form';
import { getServerTranslation } from '@/lib/i18n/server';
import { type AdminActionResult } from '@/lib/admin-action-result';
import { ModelActionResult, audit, checkCatalogWriteAdmin, extractPgCode, formatCatalogDbError, invalidateCatalog, optionalInt, positiveIntOrNull, requireAdminPerm } from './shared';
import { formatMissingConsents, formatModelBlockers } from './model-format';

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
