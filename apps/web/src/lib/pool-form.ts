import { normalizeModelId } from '@morphic/shared/models';

export const POOL_SLUG_RE = /^[a-z][a-z0-9-]{1,31}$/;
const MAX_PG_INT4 = 2_147_483_647;

/** Convert a pool display name into a valid pool slug (`^[a-z][a-z0-9-]{1,31}$` when >= 2 chars). */
export function slugifyPoolDisplayName(displayName: string): string {
  return displayName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^[^a-z]+/, '')
    .slice(0, 32)
    .replace(/-+$/, '');
}

export interface ParsedPoolValues {
  slug?: string;
  displayName: string;
  description: string | null;
  descriptionId: string | null;
  inputCreditsPer1m: number;
  outputCreditsPer1m: number;
  cachedInputCreditsPer1m: number | null;
  marginFloorBps: number;
  floorEnabled: boolean;
  status: 'active' | 'inactive';
  sortOrder: number;
  maxAttempts: number;
  stickyTtlSeconds: number;
  shareWindowMinutes: number;
  shareMinSample: number;
}

export function poolSlugConflictsWithModel(
  slug: string,
  modelPublicIds: readonly string[],
): string | null {
  const normalized = normalizeModelId(slug);
  return modelPublicIds.find((id) => normalizeModelId(id) === normalized) ?? null;
}

function parseOptionalPercentToBps(
  raw: string,
  en: boolean,
  labelEn: string,
  labelId: string,
): { value: number } | { error: string } {
  if (raw === '') return { value: 1500 };
  const percent = Number(raw);
  const bps = Math.round(percent * 100);
  if (
    !Number.isFinite(percent) ||
    percent < 0 ||
    percent > 100 ||
    Math.abs(percent * 100 - bps) > 1e-6
  ) {
    return {
      error: en
        ? `${labelEn} must be a percentage between 0 and 100 with at most 2 decimal places. (kode: invalid_input)`
        : `${labelId} harus persentase antara 0 dan 100 dengan maksimal 2 angka desimal. (kode: invalid_input)`,
    };
  }
  return { value: bps };
}

function parseIntField(
  raw: string,
  fallback: number,
  en: boolean,
  labelEn: string,
  labelId: string,
  min: number,
  max = MAX_PG_INT4,
): { value: number } | { error: string } {
  if (raw === '') return { value: fallback };
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    return {
      error: en
        ? `${labelEn} must be a whole number between ${min.toLocaleString('en-US')} and ${max.toLocaleString('en-US')}. (kode: invalid_input)`
        : `${labelId} harus bilangan bulat antara ${min.toLocaleString('id-ID')} dan ${max.toLocaleString('id-ID')}. (kode: invalid_input)`,
    };
  }
  return { value: n };
}

function parsePositiveBigIntField(
  raw: string,
  en: boolean,
  labelEn: string,
  labelId: string,
): { value: number } | { error: string } {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) {
    return {
      error: en
        ? `${labelEn} must be a whole number of at least 1. (kode: invalid_input)`
        : `${labelId} harus bilangan bulat minimal 1. (kode: invalid_input)`,
    };
  }
  return { value: n };
}

function parseOptionalPositiveBigIntField(
  raw: string,
  en: boolean,
  labelEn: string,
  labelId: string,
): { value: number | null } | { error: string } {
  if (raw === '') return { value: null };
  return parsePositiveBigIntField(raw, en, labelEn, labelId);
}

export function parsePoolForm(
  formData: FormData,
  en: boolean,
  options: { requireSlug: boolean },
): { values: ParsedPoolValues } | { error: string } {
  const str = (key: string) => String(formData.get(key) ?? '').trim();

  let slug: string | undefined;
  if (options.requireSlug || formData.has('slug')) {
    slug = str('slug');
    if (!POOL_SLUG_RE.test(slug)) {
      return {
        error: en
          ? 'Slug must start with a lowercase letter and contain only lowercase letters, digits and dashes (2 to 32 characters, e.g. fast-chat). (kode: invalid_slug)'
          : 'Slug harus diawali huruf kecil dan hanya berisi huruf kecil, angka, dan tanda hubung (2 sampai 32 karakter, misalnya fast-chat). (kode: invalid_slug)',
      };
    }
  }

  const displayName = str('displayName');
  if (!displayName || displayName.length > 200) {
    return {
      error: en
        ? 'Display name is required and must be at most 200 characters. (kode: invalid_input)'
        : 'Nama tampilan wajib diisi dan maksimal 200 karakter. (kode: invalid_input)',
    };
  }

  const description = str('description');
  const descriptionId = str('descriptionId');
  if (description.length > 1000 || descriptionId.length > 1000) {
    return {
      error: en
        ? 'Descriptions must be at most 1000 characters each. (kode: invalid_input)'
        : 'Deskripsi masing-masing maksimal 1000 karakter. (kode: invalid_input)',
    };
  }

  const input = parsePositiveBigIntField(str('inputCreditsPer1m'), en, 'Input credits / 1M', 'Kredit input / 1M');
  if ('error' in input) return { error: input.error };
  const output = parsePositiveBigIntField(str('outputCreditsPer1m'), en, 'Output credits / 1M', 'Kredit output / 1M');
  if ('error' in output) return { error: output.error };
  const cachedInput = parseOptionalPositiveBigIntField(
    str('cachedInputCreditsPer1m'),
    en,
    'Cached input credits / 1M',
    'Kredit input cache / 1M',
  );
  if ('error' in cachedInput) return { error: cachedInput.error };

  const floor = parseOptionalPercentToBps(str('marginFloorBps'), en, 'Margin floor', 'Batas margin');
  if ('error' in floor) return { error: floor.error };
  const sortOrder = parseIntField(str('sortOrder'), 0, en, 'Sort order', 'Urutan', 0);
  if ('error' in sortOrder) return { error: sortOrder.error };
  const maxAttempts = parseIntField(str('maxAttempts'), 4, en, 'Max attempts', 'Maksimal percobaan', 1);
  if ('error' in maxAttempts) return { error: maxAttempts.error };
  const stickyTtlSeconds = parseIntField(str('stickyTtlSeconds'), 1800, en, 'Sticky TTL', 'TTL sticky', 0);
  if ('error' in stickyTtlSeconds) return { error: stickyTtlSeconds.error };
  const shareWindowMinutes = parseIntField(
    str('shareWindowMinutes'),
    60,
    en,
    'Share window',
    'Jendela share',
    1,
    1440,
  );
  if ('error' in shareWindowMinutes) return { error: shareWindowMinutes.error };
  const shareMinSample = parseIntField(str('shareMinSample'), 20, en, 'Share minimum sample', 'Sample minimum share', 0);
  if ('error' in shareMinSample) return { error: shareMinSample.error };

  const statusRaw = str('status');
  const status = statusRaw === '' ? 'active' : statusRaw;
  if (status !== 'active' && status !== 'inactive') {
    return {
      error: en
        ? 'Status must be active or inactive. (kode: invalid_input)'
        : 'Status harus active atau inactive. (kode: invalid_input)',
    };
  }

  const floorEnabled = formData.get('floorEnabled') === 'on' || formData.get('floorEnabled') === 'true';

  const values: ParsedPoolValues = {
    displayName,
    description: description || null,
    descriptionId: descriptionId || null,
    inputCreditsPer1m: input.value,
    outputCreditsPer1m: output.value,
    cachedInputCreditsPer1m: cachedInput.value,
    marginFloorBps: floor.value,
    floorEnabled,
    status,
    sortOrder: sortOrder.value,
    maxAttempts: maxAttempts.value,
    stickyTtlSeconds: stickyTtlSeconds.value,
    shareWindowMinutes: shareWindowMinutes.value,
    shareMinSample: shareMinSample.value,
  };
  if (slug !== undefined) values.slug = slug;
  return { values };
}

/** Bilingual refusal used by deletePool when member models block deletion (including FK 23503 races). */
export function poolDeleteMemberRefusalMessage(
  en: boolean,
  displayName: string,
  memberCount: number,
): string {
  return en
    ? `Pool "${displayName}" still has ${memberCount} model(s). Move those models to another pool or "No pool" before deleting it.`
    : `Pool "${displayName}" masih memiliki ${memberCount} model. Pindahkan model tersebut ke pool lain atau "Tanpa pool" sebelum menghapusnya.`;
}

/** True for a PG FK violation wrapped directly or under `cause.code`. */
export function isPgForeignKeyViolation(err: unknown): boolean {
  const rec = err as { cause?: { code?: unknown }; code?: unknown } | null | undefined;
  return rec?.cause?.code === '23503' || rec?.code === '23503';
}

/** Validate an optional admin integer destined for a PG int4 column (0..2,147,483,647). */
export function parseOptionalPgInt4Input(
  value: FormDataEntryValue | null,
  en: boolean,
  labelEn: string,
  labelId: string,
): { value: number | null } | { error: string } {
  const raw = String(value ?? '').trim();
  if (raw === '') return { value: null };
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0 || n > MAX_PG_INT4) {
    return {
      error: en
        ? `${labelEn} must be a whole number between 0 and ${MAX_PG_INT4.toLocaleString('en-US')}, or empty. (kode: invalid_input)`
        : `${labelId} harus bilangan bulat antara 0 dan ${MAX_PG_INT4.toLocaleString('id-ID')}, atau dikosongkan. (kode: invalid_input)`,
    };
  }
  return { value: n };
}
