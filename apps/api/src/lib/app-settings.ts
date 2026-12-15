import { eq } from 'drizzle-orm';
import { db, schema as s } from '@morphic/db';
import { IDR_PER_USD } from '@morphic/shared/credits';
import { routerCacheTtlMs } from '../domain/router';

// Small in-process cache modeled on the router snapshot: TTL from ROUTER_CACHE_TTL_MS (default 30 s),
// one in-flight query for concurrent checkouts, stale-if-error, and a retry backoff after failures.
const STALE_RETRY_BACKOFF_MS = 5_000;

interface RateRow {
  value: unknown;
}
type RateRowLoader = () => Promise<RateRow | undefined>;

let cachedIdrPerUsd: { value: number; loadedAt: number } | null = null;
let inFlightIdrPerUsd: Promise<number> | null = null;
let retryNotBefore = 0;
let coldFallbackErrorLogged = false;

async function loadIdrPerUsdRow(): Promise<RateRow | undefined> {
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

export async function getIdrPerUsd(): Promise<number> {
  const now = Date.now();
  if (cachedIdrPerUsd && now - cachedIdrPerUsd.loadedAt < routerCacheTtlMs()) {
    return cachedIdrPerUsd.value;
  }
  if (now < retryNotBefore) return cachedIdrPerUsd?.value ?? IDR_PER_USD;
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
        console.error('[app-settings] failed to load idr_per_usd; using fallback', {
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

/** Test seam: clear the cached rate, retry state and fallback log state. */
export function invalidateAppSettingsCacheForTests(): void {
  cachedIdrPerUsd = null;
  inFlightIdrPerUsd = null;
  retryNotBefore = 0;
  coldFallbackErrorLogged = false;
}

/** Test seam: replace the DB row loader (pass null to restore). */
export function setAppSettingsLoaderForTests(loader: RateRowLoader | null): void {
  rateRowLoader = loader ?? loadIdrPerUsdRow;
}
