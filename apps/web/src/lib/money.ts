import { eq } from 'drizzle-orm';
import { IDR_PER_USD } from '@morphic/shared/credits';

// Fallback constant, also re-exported for callers that only need a static default.
export { IDR_PER_USD } from '@morphic/shared/credits';

export const rupiah = (n: number) => `Rp ${Math.round(n).toLocaleString('id-ID')}`;

const IDR_PER_USD_TTL_MS = 30_000;
// Same retry backoff as the API settings loader and router snapshot.
const STALE_RETRY_BACKOFF_MS = 5_000;

interface RateRow {
  value: unknown;
}
type RateRowLoader = () => Promise<RateRow | undefined>;

let cachedIdrPerUsd: { value: number; loadedAt: number } | null = null;
let inFlightIdrPerUsd: Promise<number> | null = null;
let retryNotBefore = 0;
let coldFallbackErrorLogged = false;
let rateCacheTtlMs = IDR_PER_USD_TTL_MS;

async function loadIdrPerUsdRow(): Promise<RateRow | undefined> {
  // Lazy import keeps this module loadable by the plain-`node` web lib tests (they inject a loader).
  const { db, schema: s } = await import('@morphic/db');
  const [row] = await db
    .select({ value: s.appSettings.value })
    .from(s.appSettings)
    .where(eq(s.appSettings.key, 'idr_per_usd'))
    .limit(1);
  return row;
}

let rateRowLoader: RateRowLoader = loadIdrPerUsdRow;

/** `app_settings.value` is jsonb; accept a positive number (or numeric string), else the fallback. */
export function parseIdrPerUsdSetting(value: unknown): number {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : IDR_PER_USD;
}

/**
 * Server-side read of `app_settings.idr_per_usd`, cached for 30 s in the same spirit as the API
 * router snapshot cache. Client components receive the resulting number as a prop.
 */
export function getIdrPerUsd(): Promise<number> {
  const now = Date.now();
  if (cachedIdrPerUsd && now - cachedIdrPerUsd.loadedAt < rateCacheTtlMs) {
    return Promise.resolve(cachedIdrPerUsd.value);
  }
  if (now < retryNotBefore) return Promise.resolve(cachedIdrPerUsd?.value ?? IDR_PER_USD);
  if (inFlightIdrPerUsd) return inFlightIdrPerUsd;

  const load = (async (): Promise<number> => {
    try {
      const row = await rateRowLoader();
      const value = parseIdrPerUsdSetting(row?.value);
      cachedIdrPerUsd = { value, loadedAt: Date.now() };
      retryNotBefore = 0;
      coldFallbackErrorLogged = false;
      return value;
    } catch (error) {
      retryNotBefore = Date.now() + STALE_RETRY_BACKOFF_MS;
      if (cachedIdrPerUsd) return cachedIdrPerUsd.value;
      if (!coldFallbackErrorLogged) {
        console.error('[money] failed to load idr_per_usd; using fallback', {
          name: (error as Error)?.name ?? 'unknown',
        });
        coldFallbackErrorLogged = true;
      }
      return IDR_PER_USD;
    } finally {
      inFlightIdrPerUsd = null;
    }
  })();

  inFlightIdrPerUsd = load;
  return load;
}

/** Clear the cached rate (used by the admin rate action after saving). */
export function invalidateIdrPerUsdCache(): void {
  cachedIdrPerUsd = null;
  inFlightIdrPerUsd = null;
  retryNotBefore = 0;
  coldFallbackErrorLogged = false;
}

/** Test seam: replace the DB row loader (pass null to restore). */
export function setMoneyRateLoaderForTests(loader: RateRowLoader | null): void {
  rateRowLoader = loader ?? loadIdrPerUsdRow;
}

/** Test seam: override the cache TTL (pass null to restore the default). */
export function setMoneyRateCacheTtlForTests(ttlMs: number | null): void {
  rateCacheTtlMs = ttlMs ?? IDR_PER_USD_TTL_MS;
}
