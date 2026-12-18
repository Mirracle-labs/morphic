'use server';

import { revalidatePath } from 'next/cache';
import { eq } from 'drizzle-orm';
import { db, schema as s } from '@morphic/db';
import { previewProviderDelete, deleteProviderSafe, type ProviderDeletePreview, type ProviderModelAction } from '@morphic/db/catalog-delete';
import { normalizeCatalog, type CatalogResult } from '@/lib/provider-catalog';
import { isUuid } from '@/lib/model-form';
import { getServerTranslation } from '@/lib/i18n/server';
import { audit, invalidateCatalog, requireAdminPerm } from './shared';
import { formatMissingConsents, formatModelBlockers } from './model-format';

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

// Per-instance stale-while-revalidate cache keyed on URL + stored credential, so only the first load waits on upstreams.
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
