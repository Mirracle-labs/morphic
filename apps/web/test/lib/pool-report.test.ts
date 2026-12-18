import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tokensToCredits } from '@morphic/shared/credits';
import {
  computePoolReport,
  effectiveCostForEntry,
  effectiveMemberCost,
  type PoolMemberInput,
  type PoolSettingsInput,
} from '@morphic/db/pool-report';

const settings: PoolSettingsInput = {
  id: 'pool-1',
  slug: 'flash',
  displayName: 'Flash',
  description: 'Fast',
  descriptionId: 'Cepat',
  inputCreditsPer1m: 1000,
  outputCreditsPer1m: 2000,
  marginFloorBps: 1500,
  floorEnabled: true,
  status: 'active',
  sortOrder: 1,
  maxAttempts: 4,
  stickyTtlSeconds: 1800,
  shareWindowMinutes: 60,
  shareMinSample: 20,
};

function member(overrides: Partial<PoolMemberInput> = {}): PoolMemberInput {
  return {
    modelId: 'm1',
    publicModelId: 'model-1',
    displayName: 'Model 1',
    modelStatus: 'active',
    inputCreditsPer1m: 500,
    outputCreditsPer1m: 800,
    providerCostInputPer1m: 600,
    providerCostOutputPer1m: 900,
    poolWeight: 100,
    poolMaxShareBps: null,
    imageTokenAllowance: null,
    providerEntries: [],
    ...overrides,
  };
}

test('effective member cost follows override-both rule, enabled entries, and model fallback', () => {
  const m = member({
    providerEntries: [
      { isEnabled: true, costInputPer1m: 700, costOutputPer1m: 1200 },
      { isEnabled: false, costInputPer1m: 99999, costOutputPer1m: 99999 },
    ],
  });
  assert.deepEqual(effectiveMemberCost(m), { input: 700, output: 1200 });
  assert.equal(
    effectiveCostForEntry(m, { isEnabled: true, costInputPer1m: 700, costOutputPer1m: null }),
    null,
    'a half-set pool entry cost is unknown, not model fallback',
  );
  assert.deepEqual(effectiveMemberCost(member({ providerEntries: [] })), { input: 600, output: 900 });
  assert.equal(
    effectiveMemberCost(member({ providerCostInputPer1m: null, providerCostOutputPer1m: null })),
    null,
  );
  // Worst case across enabled entries.
  assert.deepEqual(
    effectiveMemberCost(
      member({
        providerEntries: [
          { isEnabled: true, costInputPer1m: 700, costOutputPer1m: 1200 },
          { isEnabled: true, costInputPer1m: 800, costOutputPer1m: 1100 },
        ],
      }),
    ),
    { input: 800, output: 1200 },
  );
});

test('effectiveMemberCost treats ANY enabled unknown entry as unknown (noCostSet)', () => {
  const withUnknownEnabled = member({
    providerCostInputPer1m: null,
    providerCostOutputPer1m: null,
    providerEntries: [
      { isEnabled: true, costInputPer1m: 700, costOutputPer1m: 1200 },
      { isEnabled: true, costInputPer1m: null, costOutputPer1m: null },
      { isEnabled: false, costInputPer1m: null, costOutputPer1m: null },
    ],
  });
  assert.equal(effectiveMemberCost(withUnknownEnabled), null);

  const halfSetEnabled = member({
    providerEntries: [{ isEnabled: true, costInputPer1m: 700, costOutputPer1m: null }],
  });
  assert.equal(effectiveMemberCost(halfSetEnabled), null);

  const disabledUnknown = member({
    providerCostInputPer1m: null,
    providerCostOutputPer1m: null,
    providerEntries: [
      { isEnabled: true, costInputPer1m: 700, costOutputPer1m: 1200 },
      { isEnabled: false, costInputPer1m: null, costOutputPer1m: null },
    ],
  });
  assert.deepEqual(effectiveMemberCost(disabledUnknown), { input: 700, output: 1200 });
});

test('computePoolReport flags costs and computes margins per member', () => {
  const report = computePoolReport({
    pools: [
      {
        settings,
        members: [
          member({ modelId: 'm1' }), // 600/900 -> above floor (850/1700? no: 600<=850, 900<=1700) actually below pool prices and under floor
          member({ modelId: 'm2', providerCostInputPer1m: 1100, providerCostOutputPer1m: 2100 }),
          member({
            modelId: 'm3',
            providerCostInputPer1m: null,
            providerCostOutputPer1m: null,
          }),
        ],
      },
    ],
    usageByPoolAndModel: [],
    unbilled: { count: 0, upstreamCostCredits: 0 },
    rates: { idrPerUsd: 18_100, costFxRate: 18_100 },
    days: 7,
    since: '2026-01-01T00:00:00.000Z',
  });
  const [m1, m2, m3] = report.pools[0]!.members;
  assert.equal(m1!.flags.costAbovePoolPrice, false);
  assert.equal(m1!.flags.costAboveFloor, false);
  assert.equal(m1!.marginInputCredits, 400);
  assert.equal(m1!.marginOutputCredits, 1100);
  assert.equal(m1!.marginInputPct, 40);
  assert.ok(Math.abs(m1!.marginOutputPct! - 55) < 1e-9);
  assert.equal(m2!.flags.costAbovePoolPrice, true);
  assert.equal(m2!.flags.costAboveFloor, true);
  assert.equal(m3!.flags.noCostSet, true);
  assert.equal(m3!.flags.costAbovePoolPrice, false);
  assert.equal(m3!.flags.costAboveFloor, false);
  assert.equal(m3!.marginInputPct, null);
  assert.equal(m1!.effectiveCostCachedInputPer1m, 600);
  assert.equal(m1!.marginCachedInputCredits, 400);
  assert.equal(m1!.flags.costAboveCachedLimit, false);
});

test('computePoolReport exposes cached price, cost, margin and flag above the cached limit', () => {
  const cachedSettings: PoolSettingsInput = {
    ...settings,
    cachedInputCreditsPer1m: 600,
    floorEnabled: false,
  };
  const report = computePoolReport({
    pools: [
      {
        settings: cachedSettings,
        members: [
          member({
            modelId: 'm1',
            cachedInputCreditsPer1m: 500,
            providerCostInputPer1m: 600,
            providerCostOutputPer1m: 900,
            providerCostCachedInputPer1m: 700,
          }),
          member({
            modelId: 'm2',
            cachedInputCreditsPer1m: null,
            providerCostInputPer1m: 600,
            providerCostOutputPer1m: 900,
            providerCostCachedInputPer1m: 500,
          }),
        ],
      },
    ],
    usageByPoolAndModel: [],
    unbilled: { count: 0, upstreamCostCredits: 0 },
    rates: { idrPerUsd: 18_100, costFxRate: 18_100 },
    days: 7,
    since: '2026-01-01T00:00:00.000Z',
  });
  const pool = report.pools[0]!;
  const [m1, m2] = pool.members;
  assert.equal(pool.settings.cachedInputCreditsPer1m, 600);
  assert.equal(m1!.cachedInputCreditsPer1m, 500);
  assert.equal(m1!.effectiveCostCachedInputPer1m, 700);
  assert.equal(m1!.marginCachedInputCredits, -100);
  assert.ok(Math.abs(m1!.marginCachedInputPct! - (-100 / 600) * 100) < 1e-9);
  assert.equal(m1!.flags.costAboveCachedLimit, true);
  assert.equal(m2!.effectiveCostCachedInputPer1m, 500);
  assert.equal(m2!.marginCachedInputCredits, 100);
  assert.equal(m2!.flags.costAboveCachedLimit, false);
});

test('computePoolReport treats an incomplete entry cached override as unknown unless all model costs are present', () => {
  const mUnknown = member({
    providerCostInputPer1m: 600,
    providerCostOutputPer1m: 900,
    providerCostCachedInputPer1m: null,
    providerEntries: [
      { isEnabled: true, costInputPer1m: null, costOutputPer1m: null, costCachedInputPer1m: 400 },
    ],
  });
  const mIgnored = member({
    providerCostInputPer1m: 600,
    providerCostOutputPer1m: 900,
    providerCostCachedInputPer1m: 500,
    providerEntries: [
      { isEnabled: true, costInputPer1m: null, costOutputPer1m: null, costCachedInputPer1m: 400 },
    ],
  });
  const report = computePoolReport({
    pools: [{ settings, members: [mUnknown, mIgnored] }],
    usageByPoolAndModel: [],
    unbilled: { count: 0, upstreamCostCredits: 0 },
    rates: { idrPerUsd: 18_100, costFxRate: 18_100 },
    days: 7,
    since: '2026-01-01T00:00:00.000Z',
  });
  const [unknown, ignored] = report.pools[0]!.members;
  assert.equal(unknown!.effectiveCostCachedInputPer1m, null);
  assert.equal(unknown!.flags.noCostSet, true);
  assert.equal(ignored!.effectiveCostCachedInputPer1m, 500);
  assert.equal(ignored!.flags.noCostSet, false);
});

test('computePoolReport aggregates usage totals, shares, pinned equivalent and recent rows', () => {
  const report = computePoolReport({
    pools: [{ settings, members: [member({ modelId: 'm1' }), member({ modelId: 'm2' })] }],
    usageByPoolAndModel: [
      {
        poolId: 'pool-1',
        modelId: 'm1',
        requests: 2,
        promptTokens: 500_000,
        completionTokens: 100_000,
        creditsConsumed: 300,
        upstreamCostCredits: 200,
      },
      {
        poolId: 'pool-1',
        modelId: 'm2',
        requests: 2,
        promptTokens: 200_000,
        completionTokens: 100_000,
        creditsConsumed: 100,
        upstreamCostCredits: 50,
      },
    ],
    recentByPool: {
      'pool-1': [
        {
          id: 'u1',
          createdAt: '2026-01-02T00:00:00.000Z',
          userEmail: 'a@example.com',
          servedModelId: 'm1',
          servedModelPublicId: 'model-1',
          servedModelDisplayName: 'Model 1',
          servedModelInputCreditsPer1m: 500,
          servedModelOutputCreditsPer1m: 800,
          promptTokens: 1000,
          completionTokens: 500,
          chargeCredits: 10,
          upstreamCostCredits: 4,
          status: 'success',
        },
      ],
    },
    unbilled: { count: 2, upstreamCostCredits: 30 },
    rates: { idrPerUsd: 18_899, costFxRate: 18_100 },
    days: 7,
    since: '2026-01-01T00:00:00.000Z',
    generatedAt: '2026-01-03T00:00:00.000Z',
  });
  const pool = report.pools[0]!;
  assert.equal(pool.totals.requests, 4);
  assert.equal(pool.totals.revenueCredits, 400);
  assert.equal(pool.totals.upstreamCostCredits, 250);
  assert.equal(pool.totals.marginCredits, 150);
  assert.equal(pool.totals.marginPct, 37.5);
  assert.equal(pool.members[0]!.usage.sharePct, 50);
  assert.equal(pool.members[1]!.usage.sharePct, 50);
  assert.equal(
    pool.members[0]!.usage.pinnedEquivalentCredits,
    tokensToCredits(500_000, 500) + tokensToCredits(100_000, 800),
  );
  assert.equal(pool.recentRequests[0]!.marginCredits, 6);
  assert.equal(
    pool.recentRequests[0]!.pinnedEquivalentCredits,
    tokensToCredits(1000, 500) + tokensToCredits(500, 800),
  );
  assert.deepEqual(report.unbilled, { count: 2, upstreamCostCredits: 30 });
  assert.deepEqual(report.rates, { idrPerUsd: 18_899, costFxRate: 18_100 });
  assert.equal(pool.totals.unknownCostRequests, 0);
  assert.deepEqual(pool.unbilled, { count: 0, upstreamCostCredits: 0 });
});

test('computePoolReport keeps unknown recent costs null, counts unknown-cost rows, and maps per-pool unbilled loss', () => {
  const report = computePoolReport({
    pools: [{ settings, members: [member({ modelId: 'm1' })] }],
    usageByPoolAndModel: [
      {
        poolId: 'pool-1',
        modelId: 'm1',
        requests: 1,
        promptTokens: 1000,
        completionTokens: 500,
        creditsConsumed: 10,
        upstreamCostCredits: 0,
        unknownCostRequests: 1,
      },
    ],
    recentByPool: {
      'pool-1': [
        {
          id: 'u-unknown',
          createdAt: '2026-01-02T00:00:00.000Z',
          userEmail: 'a@example.com',
          servedModelId: 'm1',
          servedModelPublicId: 'model-1',
          servedModelDisplayName: 'Model 1',
          servedModelInputCreditsPer1m: 500,
          servedModelOutputCreditsPer1m: 800,
          promptTokens: 1000,
          completionTokens: 500,
          chargeCredits: 10,
          upstreamCostCredits: null,
          status: 'success',
        },
      ],
    },
    unbilled: { count: 3, upstreamCostCredits: 30 },
    unbilledByPool: { 'pool-1': { count: 1, upstreamCostCredits: 4 } },
    rates: { idrPerUsd: 18_100, costFxRate: 18_100 },
    days: 7,
    since: '2026-01-01T00:00:00.000Z',
  });
  const pool = report.pools[0]!;
  assert.equal(pool.recentRequests[0]!.upstreamCostCredits, null);
  assert.equal(pool.recentRequests[0]!.marginCredits, null);
  assert.equal(pool.totals.unknownCostRequests, 1);
  assert.equal(pool.members[0]!.usage.unknownCostRequests, 1);
  assert.deepEqual(pool.unbilled, { count: 1, upstreamCostCredits: 4 });
  assert.deepEqual(report.unbilled, { count: 3, upstreamCostCredits: 30 });
});
