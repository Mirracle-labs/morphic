// Pure math and validation for the admin IDR/USD rate setting. Kept separate from the server
// action so the rescale rounding and no-op rule can be unit tested without a database.

export const IDR_PER_USD_MIN = 10_000;
export const IDR_PER_USD_MAX = 30_000;

/** Parse the admin's new rate; null means invalid or outside the allowed range. */
export function parseIdrPerUsdInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const value = Number(trimmed);
  if (
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value < IDR_PER_USD_MIN ||
    value > IDR_PER_USD_MAX
  ) {
    return null;
  }
  return value;
}

/** Read a positive stored rate from app_settings jsonb, falling back when missing/invalid. */
export function parseStoredRate(value: unknown, fallback: number): number {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Saving the same rate twice is a no-op: skip work when both stored keys already equal the target.
 */
export function isSameRateUpdate(
  currentIdrPerUsd: number,
  currentCostFxRate: number,
  nextIdrPerUsd: number,
): boolean {
  return currentIdrPerUsd === nextIdrPerUsd && currentCostFxRate === nextIdrPerUsd;
}

/**
 * Rescale a stored provider cost (credits per 1M) on an FX-rate change by `new / old`, rounding up.
 * Null stays null (the column is nullable); zero stays zero.
 */
export function rescaleCost(
  cost: number | null,
  newIdrPerUsd: number,
  costFxRate: number,
): number | null {
  if (cost === null) return null;
  if (!Number.isFinite(cost) || cost < 0) throw new RangeError('cost must be a non-negative finite number');
  if (!Number.isFinite(newIdrPerUsd) || newIdrPerUsd <= 0) {
    throw new RangeError('newIdrPerUsd must be a positive finite number');
  }
  if (!Number.isFinite(costFxRate) || costFxRate <= 0) {
    throw new RangeError('costFxRate must be a positive finite number');
  }
  if (newIdrPerUsd === costFxRate) return cost;
  if (Number.isSafeInteger(cost) && Number.isSafeInteger(newIdrPerUsd) && Number.isSafeInteger(costFxRate)) {
    const numerator = BigInt(cost) * BigInt(newIdrPerUsd);
    const denominator = BigInt(costFxRate);
    return Number((numerator + denominator - 1n) / denominator);
  }
  return Math.ceil((cost * newIdrPerUsd) / costFxRate);
}

export interface StoredProviderCostColumns {
  input: number | null;
  output: number | null;
  cached: number | null;
}

/** Rescale every non-null stored provider cost column (including cached input) for an FX-rate change. */
export function rescaleStoredCosts(
  row: StoredProviderCostColumns,
  newIdrPerUsd: number,
  costFxRate: number,
): StoredProviderCostColumns & { changedFields: number } {
  const input = rescaleCost(row.input, newIdrPerUsd, costFxRate);
  const output = rescaleCost(row.output, newIdrPerUsd, costFxRate);
  const cached = rescaleCost(row.cached, newIdrPerUsd, costFxRate);
  const changedFields = [row.input, row.output, row.cached].filter((value) => value !== null).length;
  return { input, output, cached, changedFields };
}
