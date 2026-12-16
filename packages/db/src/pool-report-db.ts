import { and, desc, eq, gt, gte, inArray, isNotNull, sql } from 'drizzle-orm';
import { IDR_PER_USD } from '@morphic/shared/credits';
import { db, schema as s } from './index.ts';
import {
  computePoolReport,
  type PoolMemberInput,
  type PoolProviderEntryInput,
  type PoolReport,
  type PoolUsageAggregateRow,
  type PoolUsageDetailRow,
} from './pool-report.ts';

function parseStoredRate(value: unknown, fallback: number): number {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export interface LoadPoolReportOptions {
  /** Start of the usage window, or null for all time. */
  since: Date | null;
  days: number | null;
  now?: Date;
}

/** SELECT-only loader for the admin pools page and `pnpm db:pool-report`. */
export async function loadPoolReport(options: LoadPoolReportOptions): Promise<PoolReport> {
  const { since, days } = options;
  const now = options.now ?? new Date();

  const [rateRows, pools, modelRows, entryRows, usageRows, unbilledRows, unbilledPoolRows] = await Promise.all([
    db
      .select({ key: s.appSettings.key, value: s.appSettings.value })
      .from(s.appSettings)
      .where(inArray(s.appSettings.key, ['idr_per_usd', 'cost_fx_rate'])),
    db
      .select({
        id: s.modelPools.id,
        slug: s.modelPools.slug,
        displayName: s.modelPools.displayName,
        description: s.modelPools.description,
        descriptionId: s.modelPools.descriptionId,
        inputCreditsPer1m: s.modelPools.inputCreditsPer1m,
        outputCreditsPer1m: s.modelPools.outputCreditsPer1m,
        cachedInputCreditsPer1m: s.modelPools.cachedInputCreditsPer1m,
        marginFloorBps: s.modelPools.marginFloorBps,
        floorEnabled: s.modelPools.floorEnabled,
        status: s.modelPools.status,
        sortOrder: s.modelPools.sortOrder,
        maxAttempts: s.modelPools.maxAttempts,
        stickyTtlSeconds: s.modelPools.stickyTtlSeconds,
        shareWindowMinutes: s.modelPools.shareWindowMinutes,
        shareMinSample: s.modelPools.shareMinSample,
      })
      .from(s.modelPools)
      .orderBy(s.modelPools.sortOrder, s.modelPools.slug),
    db
      .select({
        modelId: s.models.id,
        poolId: s.models.poolId,
        publicModelId: s.models.publicModelId,
        displayName: s.models.displayName,
        modelStatus: s.models.status,
        inputCreditsPer1m: s.models.inputCreditsPer1m,
        outputCreditsPer1m: s.models.outputCreditsPer1m,
        cachedInputCreditsPer1m: s.models.cachedInputCreditsPer1m,
        providerCostInputPer1m: s.models.providerCostInputPer1m,
        providerCostOutputPer1m: s.models.providerCostOutputPer1m,
        providerCostCachedInputPer1m: s.models.providerCostCachedInputPer1m,
        poolWeight: s.models.poolWeight,
        poolMaxShareBps: s.models.poolMaxShareBps,
        imageTokenAllowance: s.models.imageTokenAllowance,
      })
      .from(s.models)
      .where(isNotNull(s.models.poolId))
      .orderBy(s.models.displayName, s.models.publicModelId),
    db
      .select({
        modelId: s.modelProviderPool.modelId,
        isEnabled: s.modelProviderPool.isEnabled,
        costInputPer1m: s.modelProviderPool.costInputPer1m,
        costOutputPer1m: s.modelProviderPool.costOutputPer1m,
        costCachedInputPer1m: s.modelProviderPool.costCachedInputPer1m,
      })
      .from(s.modelProviderPool)
      .innerJoin(s.models, eq(s.modelProviderPool.modelId, s.models.id))
      .where(isNotNull(s.models.poolId)),
    db
      .select({
        poolId: s.usageRecords.poolId,
        modelId: s.usageRecords.modelId,
        requests: sql<number>`count(*)::int`,
        promptTokens: sql<number>`coalesce(sum(${s.usageRecords.promptTokens}), 0)::float8`,
        completionTokens: sql<number>`coalesce(sum(${s.usageRecords.completionTokens}), 0)::float8`,
        creditsConsumed: sql<number>`coalesce(sum(${s.usageRecords.creditsConsumed}), 0)::float8`,
        upstreamCostCredits: sql<number>`coalesce(sum(${s.usageRecords.upstreamCostCredits}), 0)::float8`,
        unknownCostRequests: sql<number>`count(*) filter (where ${s.usageRecords.upstreamCostCredits} is null)::int`,
      })
      .from(s.usageRecords)
      .where(and(isNotNull(s.usageRecords.poolId), since ? gte(s.usageRecords.createdAt, since) : undefined))
      .groupBy(s.usageRecords.poolId, s.usageRecords.modelId),
    db
      .select({
        count: sql<number>`count(*)::int`,
        upstreamCostCredits: sql<number>`coalesce(sum(${s.usageRecords.upstreamCostCredits}), 0)::float8`,
      })
      .from(s.usageRecords)
      .where(
        and(
          eq(s.usageRecords.status, 'error'),
          gt(s.usageRecords.upstreamCostCredits, 0),
          eq(s.usageRecords.creditsConsumed, 0),
          since ? gte(s.usageRecords.createdAt, since) : undefined,
        ),
      ),
    db
      .select({
        poolId: s.usageRecords.poolId,
        count: sql<number>`count(*)::int`,
        upstreamCostCredits: sql<number>`coalesce(sum(${s.usageRecords.upstreamCostCredits}), 0)::float8`,
      })
      .from(s.usageRecords)
      .where(
        and(
          isNotNull(s.usageRecords.poolId),
          eq(s.usageRecords.status, 'error'),
          gt(s.usageRecords.upstreamCostCredits, 0),
          eq(s.usageRecords.creditsConsumed, 0),
          since ? gte(s.usageRecords.createdAt, since) : undefined,
        ),
      )
      .groupBy(s.usageRecords.poolId),
  ]);

  const recentRowsByPool = await Promise.all(
    pools.map((pool) =>
      db
        .select({
          id: s.usageRecords.id,
          createdAt: s.usageRecords.createdAt,
          userEmail: s.users.email,
          servedModelId: s.usageRecords.modelId,
          servedModelPublicId: s.models.publicModelId,
          servedModelDisplayName: s.models.displayName,
          servedModelInputCreditsPer1m: s.models.inputCreditsPer1m,
          servedModelOutputCreditsPer1m: s.models.outputCreditsPer1m,
          promptTokens: s.usageRecords.promptTokens,
          completionTokens: s.usageRecords.completionTokens,
          chargeCredits: s.usageRecords.creditsConsumed,
          upstreamCostCredits: s.usageRecords.upstreamCostCredits,
          status: s.usageRecords.status,
        })
        .from(s.usageRecords)
        .leftJoin(s.users, eq(s.usageRecords.userId, s.users.id))
        .leftJoin(s.models, eq(s.usageRecords.modelId, s.models.id))
        .where(eq(s.usageRecords.poolId, pool.id))
        .orderBy(desc(s.usageRecords.createdAt), desc(s.usageRecords.id))
        .limit(100),
    ),
  );

  const rateByKey = new Map(rateRows.map((row) => [row.key, row.value]));
  const rates = {
    idrPerUsd: parseStoredRate(rateByKey.get('idr_per_usd'), IDR_PER_USD),
    costFxRate: parseStoredRate(rateByKey.get('cost_fx_rate'), IDR_PER_USD),
  };

  const entriesByModel = new Map<string, PoolProviderEntryInput[]>();
  for (const entry of entryRows) {
    const list = entriesByModel.get(entry.modelId) ?? [];
    list.push({
      isEnabled: entry.isEnabled,
      costInputPer1m: entry.costInputPer1m,
      costOutputPer1m: entry.costOutputPer1m,
      costCachedInputPer1m: entry.costCachedInputPer1m,
    });
    entriesByModel.set(entry.modelId, list);
  }

  const membersByPool = new Map<string, PoolMemberInput[]>();
  for (const model of modelRows) {
    if (!model.poolId) continue;
    const list = membersByPool.get(model.poolId) ?? [];
    list.push({
      modelId: model.modelId,
      publicModelId: model.publicModelId,
      displayName: model.displayName,
      modelStatus: model.modelStatus,
      inputCreditsPer1m: model.inputCreditsPer1m,
      outputCreditsPer1m: model.outputCreditsPer1m,
      cachedInputCreditsPer1m: model.cachedInputCreditsPer1m,
      providerCostInputPer1m: model.providerCostInputPer1m,
      providerCostOutputPer1m: model.providerCostOutputPer1m,
      providerCostCachedInputPer1m: model.providerCostCachedInputPer1m,
      poolWeight: model.poolWeight,
      poolMaxShareBps: model.poolMaxShareBps,
      imageTokenAllowance: model.imageTokenAllowance,
      providerEntries: entriesByModel.get(model.modelId) ?? [],
    });
    membersByPool.set(model.poolId, list);
  }

  const recentByPool: Record<string, PoolUsageDetailRow[]> = {};
  pools.forEach((pool, index) => {
    recentByPool[pool.id] = recentRowsByPool[index]!.map((row) => ({
      id: row.id,
      createdAt: row.createdAt.toISOString(),
      userEmail: row.userEmail ?? null,
      servedModelId: row.servedModelId ?? null,
      servedModelPublicId: row.servedModelPublicId ?? null,
      servedModelDisplayName: row.servedModelDisplayName ?? null,
      servedModelInputCreditsPer1m: row.servedModelInputCreditsPer1m ?? null,
      servedModelOutputCreditsPer1m: row.servedModelOutputCreditsPer1m ?? null,
      promptTokens: row.promptTokens,
      completionTokens: row.completionTokens,
      chargeCredits: row.chargeCredits,
      upstreamCostCredits: row.upstreamCostCredits,
      status: row.status,
    }));
  });

  const unbilledByPool: Record<string, { count: number; upstreamCostCredits: number }> = {};
  for (const row of unbilledPoolRows) {
    if (!row.poolId) continue;
    unbilledByPool[row.poolId] = {
      count: row.count,
      upstreamCostCredits: row.upstreamCostCredits,
    };
  }

  return computePoolReport({
    pools: pools.map((pool) => ({
      settings: pool,
      members: membersByPool.get(pool.id) ?? [],
    })),
    usageByPoolAndModel: usageRows
      .filter((row): row is typeof row & { poolId: string } => row.poolId !== null)
      .map(
        (row): PoolUsageAggregateRow => ({
          poolId: row.poolId,
          modelId: row.modelId,
          requests: row.requests,
          promptTokens: row.promptTokens,
          completionTokens: row.completionTokens,
          creditsConsumed: row.creditsConsumed,
          upstreamCostCredits: row.upstreamCostCredits,
          unknownCostRequests: row.unknownCostRequests,
        }),
      ),
    recentByPool,
    unbilled: {
      count: unbilledRows[0]?.count ?? 0,
      upstreamCostCredits: unbilledRows[0]?.upstreamCostCredits ?? 0,
    },
    unbilledByPool,
    rates,
    days,
    since: since ? since.toISOString() : null,
    generatedAt: now.toISOString(),
  });
}
