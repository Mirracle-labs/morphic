// Validation for the admin model create/edit form. Pure so it can be unit tested.

import { sellCreditsPer1m } from '@morphic/shared/credits';
import { normalizeModelId } from '@morphic/shared/models';

export const MODEL_STATUSES = ['active', 'inactive', 'deprecated'] as const;
export type ModelStatus = (typeof MODEL_STATUSES)[number];

export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PG_INT4 = 2_147_483_647;

export interface ParsedModelValues {
  providerId: string;
  publicModelId: string;
  providerModelId: string;
  displayName: string;
  description: string | null;
  contextLength: number;
  capabilities: string[];
  inputCreditsPer1m: number;
  outputCreditsPer1m: number;
  cachedInputCreditsPer1m?: number | null;
  poolId?: string | null;
  poolWeight?: number;
  poolMaxShareBps?: number | null;
  imageTokenAllowance?: number | null;
  status: ModelStatus;
  providerCostInputPer1m?: number | null;
  providerCostOutputPer1m?: number | null;
  providerCostCachedInputPer1m?: number | null;
}

export interface ParseModelFormOptions {
  /** All current pool slugs; a public model id may not equal one after normalizeModelId. */
  poolSlugs?: readonly string[];
}

export function isUuid(value: string): boolean {
  return UUID_REGEX.test(value);
}

export function findPoolSlugConflict(
  publicModelId: string,
  poolSlugs: readonly string[],
): string | null {
  const normalized = normalizeModelId(publicModelId);
  return poolSlugs.find((slug) => normalizeModelId(slug) === normalized) ?? null;
}

export function poolSlugConflictMessage(publicModelId: string, slug: string, en: boolean): string {
  return en
    ? `Public Model ID "${publicModelId}" matches the pool slug "${slug}" after normalization. Choose a different model id. (kode: pool_slug_conflict)`
    : `Public Model ID "${publicModelId}" sama dengan slug pool "${slug}" setelah normalisasi. Pilih id model lain. (kode: pool_slug_conflict)`;
}

function parseOptionalNonNegInt(
  raw: string,
  en: boolean,
  labelEn: string,
  labelId: string,
  max?: number,
): { value: number | null } | { error: string } {
  if (raw === '') return { value: null };
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0 || (max !== undefined && n > max)) {
    return {
      error:
        max !== undefined
          ? en
            ? `${labelEn} must be a whole number between 0 and ${max.toLocaleString('en-US')}, or empty. (kode: invalid_input)`
            : `${labelId} harus bilangan bulat antara 0 dan ${max.toLocaleString('id-ID')}, atau dikosongkan. (kode: invalid_input)`
          : en
            ? `${labelEn} must be a whole number of 0 or more, or empty. (kode: invalid_input)`
            : `${labelId} harus bilangan bulat 0 atau lebih, atau dikosongkan. (kode: invalid_input)`,
    };
  }
  return { value: n };
}

/** Validate and normalize `FormData` for creating or updating a catalog model. */
export function parseModelForm(
  formData: FormData,
  en = true,
  options: ParseModelFormOptions = {},
): { values: ParsedModelValues; warnings: string[] } | { error: string } {
  const str = (k: string) => String(formData.get(k) ?? '').trim();

  const providerId = str('providerId');
  if (!providerId || !isUuid(providerId)) {
    return {
      error: en
        ? 'Select a valid upstream provider first. (kode: invalid_provider)'
        : 'Pilih provider upstream yang valid terlebih dahulu. (kode: invalid_provider)',
    };
  }

  const publicModelId = str('publicModelId');
  if (!publicModelId) {
    return {
      error: en
        ? 'Public Model ID is required. (kode: invalid_input)'
        : 'Public Model ID wajib diisi. (kode: invalid_input)',
    };
  }
  if (publicModelId.length > 200) {
    return {
      error: en
        ? 'Public Model ID must be at most 200 characters. (kode: invalid_input)'
        : 'Public Model ID maksimal 200 karakter. (kode: invalid_input)',
    };
  }
  if (options.poolSlugs?.length) {
    const conflict = findPoolSlugConflict(publicModelId, options.poolSlugs);
    if (conflict) return { error: poolSlugConflictMessage(publicModelId, conflict, en) };
  }

  const providerModelId = str('providerModelId');
  if (!providerModelId) {
    return {
      error: en
        ? 'Provider Model ID is required. (kode: invalid_input)'
        : 'Provider Model ID wajib diisi. (kode: invalid_input)',
    };
  }
  if (providerModelId.length > 200) {
    return {
      error: en
        ? 'Provider Model ID must be at most 200 characters. (kode: invalid_input)'
        : 'Provider Model ID maksimal 200 karakter. (kode: invalid_input)',
    };
  }

  const displayName = str('displayName');
  if (!displayName) {
    return {
      error: en
        ? 'Display Name is required. (kode: invalid_input)'
        : 'Display Name wajib diisi. (kode: invalid_input)',
    };
  }
  if (displayName.length > 200) {
    return {
      error: en
        ? 'Display Name must be at most 200 characters. (kode: invalid_input)'
        : 'Display Name maksimal 200 karakter. (kode: invalid_input)',
    };
  }

  const rawDescription = str('description');
  if (rawDescription.length > 1000) {
    return {
      error: en
        ? 'Description must be at most 1000 characters. (kode: invalid_input)'
        : 'Deskripsi maksimal 1000 karakter. (kode: invalid_input)',
    };
  }

  const capabilities = Array.from(
    new Set(
      str('capabilities')
        .split(',')
        .map((c) => c.trim())
        .filter(Boolean),
    ),
  );

  const rawContext = str('contextLength');
  const contextLength = rawContext === '' ? NaN : Number(rawContext);
  if (!Number.isSafeInteger(contextLength) || contextLength < 1024 || contextLength > MAX_PG_INT4) {
    return {
      error: en
        ? `Context length must be a whole number between 1,024 and ${MAX_PG_INT4.toLocaleString('en-US')}. (kode: invalid_input)`
        : `Context length harus bilangan bulat antara 1.024 hingga ${MAX_PG_INT4.toLocaleString('id-ID')}. (kode: invalid_input)`,
    };
  }

  let poolId: string | null | undefined;
  if (formData.has('poolId')) {
    const rawPoolId = str('poolId');
    poolId = rawPoolId === '' ? null : rawPoolId;
    if (poolId !== null && !isUuid(poolId)) {
      return {
        error: en
          ? 'Select a valid pool or "No pool". (kode: invalid_pool)'
          : 'Pilih pool yang valid atau "Tanpa pool". (kode: invalid_pool)',
      };
    }
  }

  let poolWeight: number | undefined;
  if (formData.has('poolWeight')) {
    const rawWeight = str('poolWeight');
    poolWeight = 100;
    if (rawWeight !== '') {
      const n = Number(rawWeight);
      if (!Number.isSafeInteger(n) || n < 0 || n > MAX_PG_INT4) {
        return {
          error: en
            ? `Pool weight must be a whole number between 0 and ${MAX_PG_INT4.toLocaleString('en-US')}. (kode: invalid_input)`
            : `Bobot pool harus bilangan bulat antara 0 dan ${MAX_PG_INT4.toLocaleString('id-ID')}. (kode: invalid_input)`,
        };
      }
      poolWeight = n;
    }
  }

  let poolMaxShareBps: number | null | undefined;
  if (formData.has('poolMaxShareBps')) {
    const rawSharePercent = str('poolMaxShareBps');
    poolMaxShareBps = null;
    if (rawSharePercent !== '') {
      const percent = Number(rawSharePercent);
      const bps = Math.round(percent * 100);
      if (
        !Number.isFinite(percent) ||
        percent < 0 ||
        percent > 100 ||
        Math.abs(percent * 100 - bps) > 1e-6
      ) {
        return {
          error: en
            ? 'Max share must be a percentage between 0 and 100 with at most 2 decimal places, or empty. (kode: invalid_input)'
            : 'Batas pangsa harus persentase antara 0 dan 100 dengan maksimal 2 angka desimal, atau kosong. (kode: invalid_input)',
        };
      }
      poolMaxShareBps = bps;
    }
  }

  let imageTokenAllowance: number | null | undefined;
  if (formData.has('imageTokenAllowance')) {
    const parsedImageAllowance = parseOptionalNonNegInt(
      str('imageTokenAllowance'),
      en,
      'Image token allowance',
      'Kuota token gambar',
      MAX_PG_INT4,
    );
    if ('error' in parsedImageAllowance) return { error: parsedImageAllowance.error };
    imageTokenAllowance = parsedImageAllowance.value;
  }

  const rawStatus = str('status');
  const status = rawStatus === '' ? 'active' : MODEL_STATUSES.find((s) => s === rawStatus);
  if (!status) {
    return {
      error: en
        ? 'Status must be active, inactive, or deprecated. (kode: invalid_input)'
        : 'Status harus active, inactive, atau deprecated. (kode: invalid_input)',
    };
  }

  let providerCostInputPer1m: number | null | undefined;
  if (formData.has('providerCostInputPer1m')) {
    const parsedCostIn = parseOptionalNonNegInt(
      str('providerCostInputPer1m'),
      en,
      'Upstream cost in / 1M',
      'Upstream cost in / 1M',
    );
    if ('error' in parsedCostIn) return { error: parsedCostIn.error };
    providerCostInputPer1m = parsedCostIn.value;
  }

  let providerCostOutputPer1m: number | null | undefined;
  if (formData.has('providerCostOutputPer1m')) {
    const parsedCostOut = parseOptionalNonNegInt(
      str('providerCostOutputPer1m'),
      en,
      'Upstream cost out / 1M',
      'Upstream cost out / 1M',
    );
    if ('error' in parsedCostOut) return { error: parsedCostOut.error };
    providerCostOutputPer1m = parsedCostOut.value;
  }

  let cachedInputCreditsPer1m: number | null | undefined;
  if (formData.has('cachedInputCreditsPer1m')) {
    const rawCached = str('cachedInputCreditsPer1m');
    if (rawCached === '') {
      cachedInputCreditsPer1m = null;
    } else {
      const parsedCached = Number(rawCached);
      if (!Number.isSafeInteger(parsedCached) || parsedCached < 1) {
        return {
          error: en
            ? 'Cached input credits / 1M must be a whole number of at least 1, or empty to use the input price. (kode: invalid_input)'
            : 'Kredit input cache / 1M harus bilangan bulat minimal 1, atau kosong untuk memakai harga input. (kode: invalid_input)',
        };
      }
      cachedInputCreditsPer1m = parsedCached;
    }
  }

  let providerCostCachedInputPer1m: number | null | undefined;
  if (formData.has('providerCostCachedInputPer1m')) {
    const parsedCachedCost = parseOptionalNonNegInt(
      str('providerCostCachedInputPer1m'),
      en,
      'Upstream cached input cost / 1M',
      'Biaya input cache upstream / 1M',
    );
    if ('error' in parsedCachedCost) return { error: parsedCachedCost.error };
    providerCostCachedInputPer1m = parsedCachedCost.value;
  }

  const rawIn = str('inputCreditsPer1m');
  let inputCreditsPer1m: number;
  if (rawIn === '') {
    if (providerCostInputPer1m != null) {
      inputCreditsPer1m = sellCreditsPer1m(providerCostInputPer1m);
    } else {
      return {
        error: en
          ? 'Input Credits / 1M must be a whole number of at least 1, or empty when an upstream input cost is set. (kode: invalid_input)'
          : 'Input Credits / 1M harus bilangan bulat minimal 1, atau kosong bila biaya input upstream diisi. (kode: invalid_input)',
      };
    }
  } else {
    const typedIn = Number(rawIn);
    if (!Number.isSafeInteger(typedIn) || typedIn < 1) {
      return {
        error: en
          ? 'Input Credits / 1M must be a whole number of at least 1. (kode: invalid_input)'
          : 'Input Credits / 1M harus bilangan bulat minimal 1. (kode: invalid_input)',
      };
    }
    inputCreditsPer1m = typedIn;
  }

  const rawOut = str('outputCreditsPer1m');
  let outputCreditsPer1m: number;
  if (rawOut === '') {
    if (providerCostOutputPer1m != null) {
      outputCreditsPer1m = sellCreditsPer1m(providerCostOutputPer1m);
    } else {
      return {
        error: en
          ? 'Output Credits / 1M must be a whole number of at least 1, or empty when an upstream output cost is set. (kode: invalid_input)'
          : 'Output Credits / 1M harus bilangan bulat minimal 1, atau kosong bila biaya output upstream diisi. (kode: invalid_input)',
      };
    }
  } else {
    const typedOut = Number(rawOut);
    if (!Number.isSafeInteger(typedOut) || typedOut < 1) {
      return {
        error: en
          ? 'Output Credits / 1M must be a whole number of at least 1. (kode: invalid_input)'
          : 'Output Credits / 1M harus bilangan bulat minimal 1. (kode: invalid_input)',
      };
    }
    outputCreditsPer1m = typedOut;
  }

  const warnings: string[] = [];
  if (rawIn !== '' && providerCostInputPer1m != null && inputCreditsPer1m < providerCostInputPer1m) {
    warnings.push(
      en
        ? `Input price is below the upstream input cost of ${providerCostInputPer1m} credits / 1M.`
        : `Harga input di bawah biaya input upstream sebesar ${providerCostInputPer1m} kredit / 1M.`,
    );
  }
  if (rawOut !== '' && providerCostOutputPer1m != null && outputCreditsPer1m < providerCostOutputPer1m) {
    warnings.push(
      en
        ? `Output price is below the upstream output cost of ${providerCostOutputPer1m} credits / 1M.`
        : `Harga output di bawah biaya output upstream sebesar ${providerCostOutputPer1m} kredit / 1M.`,
    );
  }

  const values: ParsedModelValues = {
    providerId,
    publicModelId,
    providerModelId,
    displayName,
    description: rawDescription || null,
    contextLength,
    capabilities,
    inputCreditsPer1m,
    outputCreditsPer1m,
    status,
  };

  if (poolId !== undefined) values.poolId = poolId;
  if (poolWeight !== undefined) values.poolWeight = poolWeight;
  if (poolMaxShareBps !== undefined) values.poolMaxShareBps = poolMaxShareBps;
  if (imageTokenAllowance !== undefined) values.imageTokenAllowance = imageTokenAllowance;
  if (cachedInputCreditsPer1m !== undefined) values.cachedInputCreditsPer1m = cachedInputCreditsPer1m;
  if (providerCostInputPer1m !== undefined) values.providerCostInputPer1m = providerCostInputPer1m;
  if (providerCostOutputPer1m !== undefined) values.providerCostOutputPer1m = providerCostOutputPer1m;
  if (providerCostCachedInputPer1m !== undefined) {
    values.providerCostCachedInputPer1m = providerCostCachedInputPer1m;
  }

  return { values, warnings };
}
