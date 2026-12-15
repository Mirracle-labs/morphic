import { tokensToCredits } from '@morphic/shared/credits';
import {
  exceedsPoolCostLimit,
  resolvePoolEntryCost,
  resolvePoolMemberCost,
} from '@morphic/shared/pool-cost';

export interface PoolRateSettings {
  idrPerUsd: number;
  costFxRate: number;
}

export interface PoolSettingsInput {
  id: string;
  slug: string;
  displayName: string;
  description: string | null;
  descriptionId: string | null;
  inputCreditsPer1m: number;
  outputCreditsPer1m: number;
  cachedInputCreditsPer1m?: number | null;
  marginFloorBps: number;
  floorEnabled: boolean;
  status: string;
  sortOrder: number;
  maxAttempts: number;
  stickyTtlSeconds: number;
  shareWindowMinutes: number;
  shareMinSample: number;
}

export interface PoolProviderEntryInput {
  isEnabled: boolean;
  costInputPer1m: number | null;
  costOutputPer1m: number | null;
  costCachedInputPer1m?: number | null;
}

export interface PoolMemberInput {
  modelId: string;
  publicModelId: string;
  displayName: string;
  modelStatus: string;
  inputCreditsPer1m: number;
  outputCreditsPer1m: number;
  cachedInputCreditsPer1m?: number | null;
  providerCostInputPer1m: number | null;
  providerCostOutputPer1m: number | null;
  providerCostCachedInputPer1m?: number | null;
  poolWeight: number;
  poolMaxShareBps: number | null;
  imageTokenAllowance: number | null;
  providerEntries: PoolProviderEntryInput[];
}

export interface PoolUsageAggregateRow {
  poolId: string;
  modelId: string | null;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  creditsConsumed: number;
  upstreamCostCredits: number;
  /** Number of rows in this group whose upstream_cost_credits was NULL. */
  unknownCostRequests?: number;
}

export interface PoolUsageDetailRow {
  id: string;
  createdAt: string;
  userEmail: string | null;
  servedModelId: string | null;
  servedModelPublicId: string | null;
  servedModelDisplayName: string | null;
  servedModelInputCreditsPer1m: number | null;
  servedModelOutputCreditsPer1m: number | null;
  promptTokens: number;
  completionTokens: number;
  chargeCredits: number;
  upstreamCostCredits: number | null;
  status: string;
}

export interface PoolUsageDetailComputed extends PoolUsageDetailRow {
  marginCredits: number | null;
  pinnedEquivalentCredits: number | null;
}

export interface PoolMemberUsageTotals {
  requests: number;
  promptTokens: number;
  completionTokens: number;
  revenueCredits: number;
  upstreamCostCredits: number;
  unknownCostRequests: number;
  pinnedEquivalentCredits: number | null;
  marginCredits: number;
  marginPct: number | null;
  sharePct: number | null;
}

export interface PoolMemberReport extends PoolMemberInput {
  effectiveCostInputPer1m: number | null;
  effectiveCostOutputPer1m: number | null;
  effectiveCostCachedInputPer1m: number | null;
  marginInputCredits: number | null;
  marginOutputCredits: number | null;
  marginCachedInputCredits: number | null;
  marginInputPct: number | null;
  marginOutputPct: number | null;
  marginCachedInputPct: number | null;
  flags: {
    costAbovePoolPrice: boolean;
    costAboveFloor: boolean;
    costAboveCachedLimit: boolean;
    noCostSet: boolean;
  };
  usage: PoolMemberUsageTotals;
}

export interface PoolUsageTotals {
  requests: number;
  promptTokens: number;
  completionTokens: number;
  revenueCredits: number;
  upstreamCostCredits: number;
  unknownCostRequests: number;
  pinnedEquivalentCredits: number | null;
  marginCredits: number;
  marginPct: number | null;
}

export interface PoolReportPool {
  settings: PoolSettingsInput;
  members: PoolMemberReport[];
  totals: PoolUsageTotals;
  /** Error rows with charge 0 and known upstream cost for this pool in the window. */
  unbilled: { count: number; upstreamCostCredits: number };
  recentRequests: PoolUsageDetailComputed[];
}

export interface PoolReportInput {
  pools: Array<{ settings: PoolSettingsInput; members: PoolMemberInput[] }>;
  usageByPoolAndModel: PoolUsageAggregateRow[];
  recentByPool?: Record<string, PoolUsageDetailRow[]>;
  /** Global across all requests in the window (not only pool requests). */
  unbilled: { count: number; upstreamCostCredits: number };
  /** Per-pool scoped to usage_records.pool_id = pool.id in the window. */
  unbilledByPool?: Record<string, { count: number; upstreamCostCredits: number }>;
  rates: PoolRateSettings;
  days: number | null;
  since: string | null;
  generatedAt?: string;
}

export interface PoolReport {
  generatedAt: string;
  days: number | null;
  since: string | null;
  rates: PoolRateSettings;
  unbilled: { count: number; upstreamCostCredits: number };
  pools: PoolReportPool[];
}

interface EffectiveCost {
  input: number;
  output: number;
}

function modelCostColumns(model: PoolMemberInput): {
  input: number | null;
  output: number | null;
  cachedInput: number | null;
} {
  return {
    input: model.providerCostInputPer1m,
    output: model.providerCostOutputPer1m,
    cachedInput: model.providerCostCachedInputPer1m ?? null,
  };
}

/** Per-entry rule shared with router.ts: override when both entry columns set; half-set is unknown. */
export function effectiveCostForEntry(
  model: PoolMemberInput,
  entry: PoolProviderEntryInput | undefined,
): EffectiveCost | null {
  const cost = resolvePoolEntryCost(
    modelCostColumns(model),
    entry
      ? {
          input: entry.costInputPer1m,
          output: entry.costOutputPer1m,
          cachedInput: entry.costCachedInputPer1m ?? null,
        }
      : undefined,
  );
  return cost ? { input: cost.input, output: cost.output } : null;
}

/**
 * Worst-case across enabled entries: ANY enabled entry with unknown cost makes the member unknown
 * (`noCostSet`), otherwise the highest input/output cost among enabled entries.
 */
export function effectiveMemberCost(model: PoolMemberInput): EffectiveCost | null {
  const cost = resolvePoolMemberCost(
    modelCostColumns(model),
    model.providerEntries.map((entry) => ({
      isEnabled: entry.isEnabled,
      input: entry.costInputPer1m,
      output: entry.costOutputPer1m,
      cachedInput: entry.costCachedInputPer1m ?? null,
    })),
  );
  return cost ? { input: cost.input, output: cost.output } : null;
}

function marginPct(price: number, cost: number | null): number | null {
  if (cost === null || price <= 0) return null;
  return ((price - cost) / price) * 100;
}

function summarizeBase(rows: PoolUsageAggregateRow[]) {
  let requests = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let revenueCredits = 0;
  let upstreamCostCredits = 0;
  let unknownCostRequests = 0;
  for (const row of rows) {
    requests += row.requests;
    promptTokens += row.promptTokens;
    completionTokens += row.completionTokens;
    revenueCredits += row.creditsConsumed;
    upstreamCostCredits += row.upstreamCostCredits;
    unknownCostRequests += row.unknownCostRequests ?? 0;
  }
  return { requests, promptTokens, completionTokens, revenueCredits, upstreamCostCredits, unknownCostRequests };
}

export function computePoolReport(input: PoolReportInput): PoolReport {
  return {
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    days: input.days,
    since: input.since,
    rates: input.rates,
    unbilled: input.unbilled,
    pools: input.pools.map(({ settings, members }) => {
      const cachedPoolPrice = settings.cachedInputCreditsPer1m ?? settings.inputCreditsPer1m;
      const memberReports: PoolMemberReport[] = members.map((member) => {
        const cost = resolvePoolMemberCost(modelCostColumns(member), member.providerEntries.map((entry) => ({
          isEnabled: entry.isEnabled,
          input: entry.costInputPer1m,
          output: entry.costOutputPer1m,
          cachedInput: entry.costCachedInputPer1m ?? null,
        })));
        const costInput = cost?.input ?? null;
        const costOutput = cost?.output ?? null;
        const costCached = cost?.cachedInput ?? null;
        const noCostSet = cost === null || costInput === null || costOutput === null || costCached === null;
        const costAbovePoolPrice =
          !noCostSet &&
          (costInput! > settings.inputCreditsPer1m || costOutput! > settings.outputCreditsPer1m);
        const costAboveFloor =
          settings.floorEnabled &&
          !noCostSet &&
          (exceedsPoolCostLimit(
            costInput!,
            settings.inputCreditsPer1m,
            true,
            settings.marginFloorBps,
          ) ||
            exceedsPoolCostLimit(
              costOutput!,
              settings.outputCreditsPer1m,
              true,
              settings.marginFloorBps,
            ));
        const costAboveCachedLimit =
          !noCostSet &&
          costCached !== null &&
          exceedsPoolCostLimit(
            costCached,
            cachedPoolPrice,
            settings.floorEnabled,
            settings.marginFloorBps,
          );
        const usageRows = input.usageByPoolAndModel.filter(
          (row) => row.poolId === settings.id && row.modelId === member.modelId,
        );
        const base = summarizeBase(usageRows);
        const pinnedEquivalentCredits = usageRows.reduce(
          (sum, row) =>
            sum +
            tokensToCredits(row.promptTokens, member.inputCreditsPer1m) +
            tokensToCredits(row.completionTokens, member.outputCreditsPer1m),
          0,
        );
        const marginCredits = base.revenueCredits - base.upstreamCostCredits;
        return {
          ...member,
          effectiveCostInputPer1m: costInput,
          effectiveCostOutputPer1m: costOutput,
          effectiveCostCachedInputPer1m: costCached,
          marginInputCredits: costInput === null ? null : settings.inputCreditsPer1m - costInput,
          marginOutputCredits: costOutput === null ? null : settings.outputCreditsPer1m - costOutput,
          marginCachedInputCredits: costCached === null ? null : cachedPoolPrice - costCached,
          marginInputPct: marginPct(settings.inputCreditsPer1m, costInput),
          marginOutputPct: marginPct(settings.outputCreditsPer1m, costOutput),
          marginCachedInputPct: marginPct(cachedPoolPrice, costCached),
          flags: { costAbovePoolPrice, costAboveFloor, costAboveCachedLimit, noCostSet },
          usage: {
            ...base,
            pinnedEquivalentCredits,
            marginCredits,
            marginPct: base.revenueCredits > 0 ? (marginCredits / base.revenueCredits) * 100 : null,
            sharePct: null,
          },
        };
      });

      const poolRows = input.usageByPoolAndModel.filter((row) => row.poolId === settings.id);
      const totalsBase = summarizeBase(poolRows);
      let pinnedTotal = 0;
      let pinnedComplete = true;
      for (const row of poolRows) {
        const member = members.find((item) => item.modelId === row.modelId);
        if (!member) {
          pinnedComplete = false;
          continue;
        }
        pinnedTotal +=
          tokensToCredits(row.promptTokens, member.inputCreditsPer1m) +
          tokensToCredits(row.completionTokens, member.outputCreditsPer1m);
      }
      const totals: PoolUsageTotals = {
        ...totalsBase,
        pinnedEquivalentCredits:
          totalsBase.requests === 0 ? 0 : pinnedComplete ? pinnedTotal : null,
        marginCredits: totalsBase.revenueCredits - totalsBase.upstreamCostCredits,
        marginPct:
          totalsBase.revenueCredits > 0
            ? ((totalsBase.revenueCredits - totalsBase.upstreamCostCredits) /
                totalsBase.revenueCredits) *
              100
            : null,
      };
      const withShares = memberReports.map((member) => ({
        ...member,
        usage: {
          ...member.usage,
          sharePct: totals.requests > 0 ? (member.usage.requests / totals.requests) * 100 : null,
        },
      }));
      const recentRequests = (input.recentByPool?.[settings.id] ?? []).map((row) => {
        const inputPrice = row.servedModelInputCreditsPer1m;
        const outputPrice = row.servedModelOutputCreditsPer1m;
        const pinnedEquivalentCredits =
          inputPrice === null || outputPrice === null
            ? null
            : tokensToCredits(row.promptTokens, inputPrice) +
              tokensToCredits(row.completionTokens, outputPrice);
        return {
          ...row,
          marginCredits:
            row.upstreamCostCredits === null ? null : row.chargeCredits - row.upstreamCostCredits,
          pinnedEquivalentCredits,
        };
      });
      return {
        settings,
        members: withShares,
        totals,
        unbilled: input.unbilledByPool?.[settings.id] ?? { count: 0, upstreamCostCredits: 0 },
        recentRequests,
      };
    }),
  };
}
