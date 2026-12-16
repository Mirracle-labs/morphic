/**
 * Shared pool effective-cost rules (router no-loss and pool report).
 *
 * A pool-entry input/output override applies only when BOTH columns are set; exactly one set
 * counts as unknown, never as the model's cost. With no complete entry override, fall back to
 * the model's provider cost when both input and output columns are configured.
 *
 * Cached input cost follows the same override rule:
 * - complete entry override: entry cached column, null -> entry input cost;
 * - no complete entry override: model cached column, null -> model input cost;
 * - if an entry sets a cached override while its input/output override is incomplete, that
 *   entry cached value is ignored only when the model explicitly has all three costs
 *   (input, output and cached); otherwise the candidate's cached cost is unknown (null).
 */

export interface PoolCostColumns {
  input: number | null;
  output: number | null;
  cachedInput?: number | null;
}

export interface PoolCostEntryColumns {
  isEnabled?: boolean;
  input?: number | null;
  output?: number | null;
  cachedInput?: number | null;
}

export interface EffectivePoolCost {
  input: number;
  output: number;
}

export interface ResolvedPoolCost extends EffectivePoolCost {
  cachedInput: number;
}

const hasValue = (value: number | null | undefined): value is number =>
  value !== null && value !== undefined;

/** Full effective cost including cached input; null when any required direction is unknown. */
export function resolvePoolEntryCost(
  model: PoolCostColumns,
  entry?: PoolCostEntryColumns,
): ResolvedPoolCost | null {
  if (entry) {
    const entryInput = entry.input;
    const entryOutput = entry.output;
    const entryCached = entry.cachedInput;
    const hasInput = hasValue(entryInput);
    const hasOutput = hasValue(entryOutput);
    if (hasInput && hasOutput) {
      return {
        input: entryInput,
        output: entryOutput,
        cachedInput: hasValue(entryCached) ? entryCached : entryInput,
      };
    }
    if (hasInput !== hasOutput) return null;
    if (hasValue(entryCached)) {
      const modelInput = model.input;
      const modelOutput = model.output;
      const modelCached = model.cachedInput;
      if (!hasValue(modelInput) || !hasValue(modelOutput) || !hasValue(modelCached)) return null;
      return { input: modelInput, output: modelOutput, cachedInput: modelCached };
    }
  }
  const modelInput = model.input;
  const modelOutput = model.output;
  if (!hasValue(modelInput) || !hasValue(modelOutput)) return null;
  const modelCached = model.cachedInput;
  return {
    input: modelInput,
    output: modelOutput,
    cachedInput: hasValue(modelCached) ? modelCached : modelInput,
  };
}

/** Backward-compatible input/output-only helper. */
export function effectivePoolEntryCost(
  model: PoolCostColumns,
  entry?: PoolCostEntryColumns,
): EffectivePoolCost | null {
  const cost = resolvePoolEntryCost(model, entry);
  return cost ? { input: cost.input, output: cost.output } : null;
}

/**
 * Worst-case across enabled entries: ANY enabled entry with unknown cost makes the member unknown;
 * otherwise the highest input, output and cached input cost among enabled entries.
 */
export function resolvePoolMemberCost(
  model: PoolCostColumns,
  entries: readonly PoolCostEntryColumns[],
): ResolvedPoolCost | null {
  const enabled = entries.filter((entry) => entry.isEnabled !== false);
  if (enabled.length === 0) return resolvePoolEntryCost(model);
  let input = -Infinity;
  let output = -Infinity;
  let cachedInput = -Infinity;
  for (const entry of enabled) {
    const cost = resolvePoolEntryCost(model, entry);
    if (!cost) return null;
    input = Math.max(input, cost.input);
    output = Math.max(output, cost.output);
    cachedInput = Math.max(cachedInput, cost.cachedInput);
  }
  return { input, output, cachedInput };
}

/** Backward-compatible input/output-only helper. */
export function effectivePoolMemberCost(
  model: PoolCostColumns,
  entries: readonly PoolCostEntryColumns[],
): EffectivePoolCost | null {
  const cost = resolvePoolMemberCost(model, entries);
  return cost ? { input: cost.input, output: cost.output } : null;
}

/**
 * No-loss rule 1 limit check, using exact integer arithmetic when possible:
 * floor enabled -> cost > price × (1 − floor bps / 10000); floor off -> cost > price.
 */
export function exceedsPoolCostLimit(
  cost: number,
  price: number,
  floorEnabled: boolean,
  marginFloorBps: number,
): boolean {
  if (!floorEnabled) return cost > price;
  if (Number.isInteger(cost) && Number.isInteger(price)) {
    return BigInt(cost) * 10_000n > BigInt(price) * BigInt(10_000 - marginFloorBps);
  }
  return cost > price * (1 - marginFloorBps / 10_000);
}
