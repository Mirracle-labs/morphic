/**
 * Pooling Phase 1D: router snapshot cache + route plan.
 *
 * Cache mechanics (single-flight, stale-if-error, unknown ids) use the injected
 * snapshot loader seam. Candidate filtering, deprecation and circuit behaviour
 * use the real test DB harness (`.env.test` + `test-guard`) and clean up after
 * themselves. Every test starts from a fresh snapshot.
 */
import { after, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { db, schema as s } from '@morphic/db';
import { inArray } from 'drizzle-orm';
import { encrypt, encryptProviderKeys } from '@morphic/shared/provider-crypto';
import {
  createMemoryPoolStateStore,
  recordPoolShareServe,
  setPoolStateStoreForTests,
  writeStickyModel,
  type PoolStateStore,
} from './pool-state';
import type {
  ResolvedRoute,
  RoutePlan,
  RouterModelPoolSource,
  RouterModelSource,
  RouterPoolSource,
  RouterProviderSource,
  RouterSnapshotSource,
} from './router.js';

process.env.TEST_UPSTREAM_KEY = 'sk-router-1d-secret-0f3a';
// Read by `circuit-breaker.ts` at import time; keep the threshold low so tests can
// open a circuit with two recordFailure calls.
process.env.CB_FAILURE_THRESHOLD = '2';
process.env.CB_FAILURE_WINDOW_MS = '60000';
process.env.CB_OPEN_DURATION_MS = '120000';

const {
  coolDownKey,
  createRoutePlan,
  invalidateRouterCache,
  resetKeyCooldownsForTests,
  routableModelIds,
  setRouterSnapshotLoaderForTests,
} = await import('./router.js');
const { keyCooldownMs } = await import('./completion.js');
const { recordFailure } = await import('./circuit-breaker.js');

const uid = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type CreatedPlan = Awaited<ReturnType<typeof createRoutePlan>>;
type PlannedRoute = NonNullable<Awaited<ReturnType<RoutePlan['next']>>>;

function requirePlan(result: CreatedPlan): RoutePlan {
  if (result.kind !== 'ok') throw new Error('expected a route plan');
  return result.plan;
}

async function collectRoutes(plan: RoutePlan): Promise<PlannedRoute[]> {
  const routes: PlannedRoute[] = [];
  for (;;) {
    const route = await plan.next();
    if (!route) break;
    routes.push(route);
  }
  return routes;
}

// ── Snapshot-source fixtures (test seam) ─────────────────────────────────────

function seamModel(overrides: Partial<RouterModelSource> & Pick<RouterModelSource, 'id'>): RouterModelSource {
  return {
    providerId: 'provider-x',
    publicModelId: overrides.id,
    providerModelId: 'upstream/model',
    contextLength: 8192,
    capabilities: [],
    inputCreditsPer1m: 10,
    outputCreditsPer1m: 20,
    cachedInputCreditsPer1m: null,
    providerCostInputPer1m: null,
    providerCostOutputPer1m: null,
    providerCostCachedInputPer1m: null,
    status: 'active',
    poolId: null,
    poolWeight: 100,
    poolMaxShareBps: null,
    imageTokenAllowance: null,
    replacementModelAlias: null,
    fallbackProviderId: null,
    ...overrides,
  };
}

function seamProvider(id: string, overrides: Partial<RouterProviderSource> = {}): RouterProviderSource {
  return {
    id,
    name: `seam-${id}`,
    baseUrl: 'http://seam.test',
    encryptedCredentials: null,
    credentialReference: 'env:TEST_UPSTREAM_KEY',
    status: 'active',
    ...overrides,
  };
}

function seamPool(
  overrides: Partial<RouterPoolSource> &
    Pick<RouterPoolSource, 'id' | 'modelId' | 'providerId' | 'providerModelId'>,
): RouterPoolSource {
  return {
    priority: 1,
    weight: 100,
    isEnabled: true,
    costInputPer1m: null,
    costOutputPer1m: null,
    costCachedInputPer1m: null,
    ttfbTimeoutMs: null,
    supportsTools: true,
    supportsParallelTools: true,
    supportsReasoning: false,
    reasoningEchoRequired: false,
    supportsVision: false,
    usageInStream: true,
    contextLength: null,
    maxOutputTokens: null,
    apiFormat: 'openai',
    ...overrides,
  };
}

function seamModelPool(
  overrides: Partial<RouterModelPoolSource> & Pick<RouterModelPoolSource, 'id' | 'slug'>,
): RouterModelPoolSource {
  return {
    displayName: overrides.slug,
    description: null,
    inputCreditsPer1m: 100,
    outputCreditsPer1m: 200,
    cachedInputCreditsPer1m: null,
    marginFloorBps: 1500,
    floorEnabled: true,
    status: 'active',
    sortOrder: 1,
    maxAttempts: 4,
    stickyTtlSeconds: 1800,
    shareWindowMinutes: 60,
    shareMinSample: 20,
    ...overrides,
  };
}

// ── DB fixtures ─────────────────────────────────────────────────────────────

const created = {
  poolIds: [] as string[],
  modelIds: [] as string[],
  providerIds: [] as string[],
};

async function mkProvider(
  opts: {
    status?: 'active' | 'disabled';
    credentialReference?: string | null;
    encryptedCredentials?: string | null;
  } = {},
): Promise<{ id: string; name: string }> {
  const tag = uid();
  const [provider] = await db
    .insert(s.providers)
    .values({
      name: `p1d-${tag}`,
      baseUrl: 'http://127.0.0.1:1',
      credentialReference: opts.credentialReference === undefined ? 'env:TEST_UPSTREAM_KEY' : opts.credentialReference,
      encryptedCredentials: opts.encryptedCredentials ?? null,
      status: opts.status ?? 'active',
    })
    .returning();
  created.providerIds.push(provider!.id);
  return provider!;
}

async function mkModel(
  providerId: string,
  opts: {
    publicModelId?: string;
    providerModelId?: string;
    status?: 'active' | 'inactive' | 'deprecated';
    replacementModelAlias?: string | null;
    fallbackProviderId?: string | null;
    inputCreditsPer1m?: number;
    outputCreditsPer1m?: number;
    contextLength?: number;
  } = {},
): Promise<{ id: string; publicModelId: string; providerModelId: string }> {
  const tag = uid();
  const [model] = await db
    .insert(s.models)
    .values({
      providerId,
      publicModelId: opts.publicModelId ?? `p1d-model-${tag}`,
      providerModelId: opts.providerModelId ?? `upstream/p1d-${tag}`,
      displayName: 'P1D router test',
      contextLength: opts.contextLength ?? 8192,
      inputCreditsPer1m: opts.inputCreditsPer1m ?? 100,
      outputCreditsPer1m: opts.outputCreditsPer1m ?? 200,
      status: opts.status ?? 'active',
      replacementModelAlias: opts.replacementModelAlias ?? null,
      fallbackProviderId: opts.fallbackProviderId ?? null,
    })
    .returning();
  created.modelIds.push(model!.id);
  return model!;
}

async function mkPool(
  modelId: string,
  providerId: string,
  opts: {
    providerModelId?: string;
    priority?: number;
    weight?: number;
    isEnabled?: boolean;
    costInputPer1m?: number | null;
    costOutputPer1m?: number | null;
    ttfbTimeoutMs?: number | null;
  } = {},
): Promise<{ id: string }> {
  const tag = uid();
  const [row] = await db
    .insert(s.modelProviderPool)
    .values({
      modelId,
      providerId,
      providerModelId: opts.providerModelId ?? `upstream/pool-${tag}`,
      priority: opts.priority ?? 1,
      weight: opts.weight ?? 100,
      isEnabled: opts.isEnabled ?? true,
      costInputPer1m: opts.costInputPer1m ?? null,
      costOutputPer1m: opts.costOutputPer1m ?? null,
      ttfbTimeoutMs: opts.ttfbTimeoutMs ?? null,
    })
    .returning();
  created.poolIds.push(row!.id);
  return row!;
}

afterEach(() => {
  delete process.env.POOL_ENABLED;
  delete process.env.CB_LAST_RESORT;
  delete process.env.ROUTER_CACHE_TTL_MS;
  setRouterSnapshotLoaderForTests(null);
  invalidateRouterCache();
});

after(async () => {
  // RESTRICT: pool rows must go before models/providers.
  if (created.poolIds.length) {
    await db.delete(s.modelProviderPool).where(inArray(s.modelProviderPool.id, created.poolIds));
  }
  if (created.modelIds.length) {
    await db.delete(s.models).where(inArray(s.models.id, created.modelIds));
  }
  if (created.providerIds.length) {
    await db.delete(s.providers).where(inArray(s.providers.id, created.providerIds));
  }
});

// ── Tests ───────────────────────────────────────────────────────────────────

test('1D: ascending priority, weighted spread inside a priority and non-positive weights last', async () => {
  process.env.POOL_ENABLED = 'true';
  const model = seamModel({ id: 'seam-order-model', publicModelId: 'seam-order-model' });
  const providers = ['a', 'b', 'c', 'd'].map((id) => seamProvider(`seam-order-${id}`));
  const source: RouterSnapshotSource = {
    models: [model],
    providers,
    pool: [
      seamPool({ id: 'e-a', modelId: model.id, providerId: 'seam-order-a', providerModelId: 'model-a', priority: 1, weight: 1 }),
      seamPool({ id: 'e-b', modelId: model.id, providerId: 'seam-order-b', providerModelId: 'model-b', priority: 1, weight: 3 }),
      seamPool({ id: 'e-c', modelId: model.id, providerId: 'seam-order-c', providerModelId: 'model-c', priority: 2, weight: 100 }),
      seamPool({ id: 'e-d', modelId: model.id, providerId: 'seam-order-d', providerModelId: 'model-d', priority: 1, weight: 0 }),
    ],
    modelPools: [],
  };
  setRouterSnapshotLoaderForTests(async () => source);
  invalidateRouterCache();

  // rng = 0.5 over priority-1 weights [1, 3]: roll = 2 -> B first, then A.
  const weighted = requirePlan(await createRoutePlan(model.publicModelId, { rng: () => 0.5 }));
  const weightedRoutes = await collectRoutes(weighted);
  assert.deepEqual(
    weightedRoutes.map((route) => route.providerModelId),
    ['model-b', 'model-a', 'model-d', 'model-c'],
  );
  assert.deepEqual(
    weightedRoutes.map((route) => route.attemptIndex),
    [0, 1, 2, 3],
  );
  assert.deepEqual(
    weightedRoutes.map((route) => route.isUsingFallback),
    [false, true, true, true],
  );

  // rng = 0 always picks the first remaining positive-weight entry.
  invalidateRouterCache();
  const stable = requirePlan(await createRoutePlan(model.publicModelId, { rng: () => 0 }));
  assert.deepEqual(
    (await collectRoutes(stable)).map((route) => route.providerModelId),
    ['model-a', 'model-b', 'model-d', 'model-c'],
  );
});

test('multi-key: each key of a provider is a candidate, sharing the provider weight', async () => {
  process.env.POOL_ENABLED = 'true';
  process.env.PROVIDER_ENC_KEY = 'a'.repeat(64);
  const model = seamModel({ id: 'seam-keys-model', publicModelId: 'seam-keys-model' });
  const source: RouterSnapshotSource = {
    models: [model],
    providers: [
      seamProvider('seam-keys-a', { encryptedCredentials: encryptProviderKeys(['sk-a1', 'sk-a2', 'sk-a3']), credentialReference: null }),
      seamProvider('seam-keys-b', { encryptedCredentials: encrypt('sk-b'), credentialReference: null }),
    ],
    pool: [
      seamPool({ id: 'k-a', modelId: model.id, providerId: 'seam-keys-a', providerModelId: 'model-a', weight: 100 }),
      seamPool({ id: 'k-b', modelId: model.id, providerId: 'seam-keys-b', providerModelId: 'model-b', weight: 100 }),
    ],
    modelPools: [],
  };
  setRouterSnapshotLoaderForTests(async () => source);
  invalidateRouterCache();

  const plan = requirePlan(await createRoutePlan(model.publicModelId, { rng: () => 0 }));
  assert.equal(plan.candidateCount, 4, 'three keys on A plus one on B');
  const routes = await collectRoutes(plan);
  // rng 0 keeps the build order: A's keys (weight 100/3 each), then B.
  assert.deepEqual(routes.map((route) => route.credential), ['sk-a1', 'sk-a2', 'sk-a3', 'sk-b']);

  // A's three keys together weigh 100, the same as B: a roll just past 100 lands on B first.
  invalidateRouterCache();
  const split = requirePlan(await createRoutePlan(model.publicModelId, { rng: () => 0.51 }));
  assert.equal((await collectRoutes(split))[0]!.credential, 'sk-b');
});

test('multi-key: a cooled key is skipped while its provider has a free key, and tried again when all are cooling', async () => {
  process.env.POOL_ENABLED = 'true';
  process.env.PROVIDER_ENC_KEY = 'a'.repeat(64);
  resetKeyCooldownsForTests();
  const model = seamModel({ id: 'seam-cool-model', publicModelId: 'seam-cool-model' });
  const source: RouterSnapshotSource = {
    models: [model],
    providers: [seamProvider('seam-cool-a', { encryptedCredentials: encryptProviderKeys(['sk-c1', 'sk-c2']), credentialReference: null })],
    pool: [seamPool({ id: 'c-a', modelId: model.id, providerId: 'seam-cool-a', providerModelId: 'model-a' })],
    modelPools: [],
  };
  setRouterSnapshotLoaderForTests(async () => source);
  invalidateRouterCache();

  const first = requirePlan(await createRoutePlan(model.publicModelId, { rng: () => 0 }));
  const firstRoute = (await first.next())!;
  assert.equal(firstRoute.credential, 'sk-c1');
  assert.equal(firstRoute.keyCount, 2);

  // sk-c1 hit its limit: the next request goes straight to sk-c2, no attempt spent on sk-c1.
  assert.equal(coolDownKey(firstRoute, 60_000), true, 'sk-c2 is still free');
  const second = requirePlan(await createRoutePlan(model.publicModelId, { rng: () => 0 }));
  assert.deepEqual((await collectRoutes(second)).map((route) => route.credential), ['sk-c2']);

  // Both cooling: the provider is still tried with every key rather than dropped.
  assert.equal(coolDownKey({ providerId: 'seam-cool-a', credential: 'sk-c2' }, 60_000), false, 'no free key left');
  const third = requirePlan(await createRoutePlan(model.publicModelId, { rng: () => 0 }));
  assert.deepEqual((await collectRoutes(third)).map((route) => route.credential), ['sk-c1', 'sk-c2']);
  resetKeyCooldownsForTests();
});

test('multi-key: rate-limit cooldown follows Retry-After within 5 s to 10 min', () => {
  const now = Date.parse('2026-12-10T00:00:00Z');
  assert.equal(keyCooldownMs(null, now), 60_000);
  assert.equal(keyCooldownMs('30', now), 30_000);
  assert.equal(keyCooldownMs('1', now), 5_000);
  assert.equal(keyCooldownMs('99999', now), 600_000);
  assert.equal(keyCooldownMs('Thu, 10 Dec 2026 00:02:00 GMT', now), 120_000);
  assert.equal(keyCooldownMs('garbage', now), 60_000);
});

test('1D: disabled pool rows, disabled providers, missing credentials and inactive models are filtered', async () => {
  process.env.POOL_ENABLED = 'true';
  const keep = await mkProvider();
  const disabledProvider = await mkProvider({ status: 'disabled' });
  const noCredential = await mkProvider({ credentialReference: null });
  const disabledEntry = await mkProvider();

  const model = await mkModel(keep.id, { status: 'active' });
  await mkPool(model.id, keep.id, { providerModelId: 'keep/upstream', priority: 1 });
  await mkPool(model.id, disabledProvider.id, { priority: 1 });
  await mkPool(model.id, noCredential.id, { priority: 1 });
  await mkPool(model.id, disabledEntry.id, { priority: 1, isEnabled: false });

  const plan = requirePlan(await createRoutePlan(model.publicModelId));
  assert.equal(plan.candidateCount, 1);
  const route = await plan.next();
  assert.equal(route?.providerId, keep.id);
  assert.equal(route?.providerModelId, 'keep/upstream');

  const inactive = await mkModel(keep.id, { status: 'inactive' });
  invalidateRouterCache();
  assert.deepEqual(await createRoutePlan(inactive.publicModelId), { kind: 'not_found' });
});

test('1D: legacy candidates are used only when the pool is empty', async () => {
  process.env.POOL_ENABLED = 'true';
  const primary = await mkProvider();
  const fallback = await mkProvider();
  const model = await mkModel(primary.id, {
    providerModelId: 'legacy/upstream',
    fallbackProviderId: fallback.id,
  });

  const legacyPlan = requirePlan(await createRoutePlan(model.publicModelId));
  assert.equal(legacyPlan.candidateCount, 2);
  const legacyRoutes = await collectRoutes(legacyPlan);
  assert.deepEqual(
    legacyRoutes.map((route) => route.providerId),
    [primary.id, fallback.id],
  );
  assert.deepEqual(
    legacyRoutes.map((route) => route.providerModelId),
    ['legacy/upstream', 'legacy/upstream'],
  );
  assert.equal(legacyRoutes[0]?.isUsingFallback, false);
  assert.equal(legacyRoutes[1]?.isUsingFallback, true);
  assert.equal(legacyRoutes[1]?.attemptIndex, 1);

  // A single enabled pool row wins over primary + fallback; never mixed (D2).
  const poolPrimary = await mkProvider();
  const poolFallback = await mkProvider();
  const poolProvider = await mkProvider();
  const pooled = await mkModel(poolPrimary.id, {
    providerModelId: 'legacy/upstream',
    fallbackProviderId: poolFallback.id,
  });
  await mkPool(pooled.id, poolProvider.id, { providerModelId: 'pool/upstream' });

  invalidateRouterCache();
  const pooledPlan = requirePlan(await createRoutePlan(pooled.publicModelId));
  assert.equal(pooledPlan.candidateCount, 1);
  assert.equal((await pooledPlan.next())?.providerId, poolProvider.id);
});

test('1D: POOL_ENABLED=false ignores pool rows (while default unset enables pool)', async () => {
  const primary = await mkProvider();
  const pooled = await mkProvider();
  const model = await mkModel(primary.id, { providerModelId: 'legacy/upstream' });
  await mkPool(model.id, pooled.id, { providerModelId: 'pool/upstream' });

  // Default (unset) enables pool routing
  delete process.env.POOL_ENABLED;
  invalidateRouterCache();
  const defaultPlan = requirePlan(await createRoutePlan(model.publicModelId));
  assert.equal(defaultPlan.candidateCount, 1);
  assert.equal((await defaultPlan.next())?.providerId, pooled.id);

  // Explicit kill-switch POOL_ENABLED=false falls back to legacy primary
  process.env.POOL_ENABLED = 'false';
  invalidateRouterCache();
  const legacyPlan = requirePlan(await createRoutePlan(model.publicModelId));
  assert.equal(legacyPlan.candidateCount, 1);
  assert.equal((await legacyPlan.next())?.providerId, primary.id);

  process.env.POOL_ENABLED = 'true';
  invalidateRouterCache();
  const poolPlan = requirePlan(await createRoutePlan(model.publicModelId));
  assert.equal(poolPlan.candidateCount, 1);
  assert.equal((await poolPlan.next())?.providerId, pooled.id);
});

test('1D: deprecation redirect uses the replacement pool, pricing and model id', async () => {
  process.env.POOL_ENABLED = 'true';
  const deprecatedProvider = await mkProvider();
  const replacementPrimary = await mkProvider({ credentialReference: null });
  const replacementPool = await mkProvider();

  const replacement = await mkModel(replacementPrimary.id, {
    inputCreditsPer1m: 333,
    outputCreditsPer1m: 444,
    contextLength: 65536,
  });
  await mkPool(replacement.id, replacementPool.id, {
    providerModelId: 'replacement/upstream',
    priority: 1,
    costInputPer1m: 55,
    costOutputPer1m: 66,
    ttfbTimeoutMs: 1234,
  });

  const deprecated = await mkModel(deprecatedProvider.id, {
    status: 'deprecated',
    replacementModelAlias: replacement.publicModelId,
    inputCreditsPer1m: 111,
    outputCreditsPer1m: 222,
  });

  const plan = requirePlan(await createRoutePlan(deprecated.publicModelId));
  assert.equal(plan.modelId, replacement.id);
  assert.equal(plan.contextLength, 65536);
  assert.deepEqual(plan.pricing, { inputCreditsPer1m: 333, outputCreditsPer1m: 444, cachedInputCreditsPer1m: null });
  assert.equal(
    plan.deprecationWarning,
    `model '${deprecated.publicModelId}' is deprecated; redirected to '${replacement.publicModelId}'`,
  );
  assert.equal(plan.candidateCount, 1);

  const route = await plan.next();
  assert.equal(route?.providerId, replacementPool.id);
  assert.equal(route?.providerModelId, 'replacement/upstream');
  assert.equal(route?.modelId, replacement.id);
  assert.equal(route?.ttfbTimeoutMs, 1234);
  assert.deepEqual(route?.upstreamPricing, { inputCreditsPer1m: 55, outputCreditsPer1m: 66, cachedInputCreditsPer1m: 55 });
});

test('1D: deprecation redirect is skipped when every replacement circuit is open', async () => {
  process.env.POOL_ENABLED = 'true';
  const deprecatedProvider = await mkProvider();
  const replacementPool = await mkProvider();

  const replacement = await mkModel(replacementPool.id);
  await mkPool(replacement.id, replacementPool.id, { providerModelId: 'replacement/open' });

  const deprecated = await mkModel(deprecatedProvider.id, {
    status: 'deprecated',
    replacementModelAlias: replacement.publicModelId,
    providerModelId: 'deprecated/upstream',
  });

  // Two failures trip CB_FAILURE_THRESHOLD=2 for the replacement candidate.
  await recordFailure(replacementPool.id, 'replacement/open');
  await recordFailure(replacementPool.id, 'replacement/open');

  const plan = requirePlan(await createRoutePlan(deprecated.publicModelId));
  assert.equal(plan.modelId, deprecated.id);
  assert.equal(plan.deprecationWarning, `model '${deprecated.publicModelId}' is deprecated`);
  assert.equal(plan.candidateCount, 1);
  assert.equal((await plan.next())?.providerId, deprecatedProvider.id);
});

test('1D: not_found, zero candidates and all-open circuits are distinct outcomes', async () => {
  delete process.env.POOL_ENABLED;
  delete process.env.CB_LAST_RESORT;

  assert.deepEqual(await createRoutePlan(`missing-${uid()}`), { kind: 'not_found' });

  const disabledProvider = await mkProvider({ status: 'disabled' });
  const noCandidate = await mkModel(disabledProvider.id);
  invalidateRouterCache();
  const emptyPlan = requirePlan(await createRoutePlan(noCandidate.publicModelId));
  assert.equal(emptyPlan.candidateCount, 0);
  assert.equal(await emptyPlan.next(), null);
  assert.equal(emptyPlan.retryAfterMs(), null);

  const provider = await mkProvider();
  const model = await mkModel(provider.id, { providerModelId: 'open/upstream' });
  await recordFailure(provider.id, 'open/upstream');
  await recordFailure(provider.id, 'open/upstream');

  invalidateRouterCache();
  const openPlan = requirePlan(await createRoutePlan(model.publicModelId));
  assert.equal(openPlan.candidateCount, 1);
  assert.equal(await openPlan.next(), null);
  const retryAfterMs = openPlan.retryAfterMs();
  assert.equal(typeof retryAfterMs, 'number');
  assert.ok((retryAfterMs ?? 0) > 0);
});

test('1D: 50 concurrent callers share one snapshot refresh (single-flight)', async () => {
  process.env.ROUTER_CACHE_TTL_MS = '30000';
  let loads = 0;
  setRouterSnapshotLoaderForTests(async () => {
    loads += 1;
    await delay(25);
    return { models: [], providers: [], pool: [], modelPools: [] };
  });
  invalidateRouterCache();

  await Promise.all(Array.from({ length: 50 }, () => createRoutePlan(`missing-${uid()}`)));
  assert.equal(loads, 1);

  await createRoutePlan(`missing-${uid()}`);
  assert.equal(loads, 1, 'a warm snapshot is served from memory');
});

test('1D: a failed refresh serves the stale snapshot and backs off 5 s', async () => {
  process.env.ROUTER_CACHE_TTL_MS = '0';
  const model = seamModel({ id: 'seam-stale-model', publicModelId: 'seam-stale-model' });
  let loads = 0;
  const goodSource: RouterSnapshotSource = { models: [model], providers: [], pool: [], modelPools: [] };

  setRouterSnapshotLoaderForTests(async () => {
    loads += 1;
    return goodSource;
  });
  invalidateRouterCache();
  assert.equal((await createRoutePlan(model.publicModelId)).kind, 'ok');
  assert.equal(loads, 1);

  const errors: unknown[][] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args);
  };
  try {
    setRouterSnapshotLoaderForTests(async () => {
      loads += 1;
      throw new Error('snapshot boom');
    });

    const stale = await createRoutePlan(model.publicModelId);
    assert.equal(stale.kind, 'ok');
    assert.equal(loads, 2);

    // Inside the 5 s backoff the stale snapshot is used without another attempt.
    assert.equal((await createRoutePlan(model.publicModelId)).kind, 'ok');
    assert.equal(loads, 2);

    assert.ok(
      errors.some((args) => String(args[0]).includes('routing snapshot refresh failed')),
      'the refresh failure is logged',
    );

    // With no successful load ever, the error propagates to the caller (1E maps it to 503).
    invalidateRouterCache();
    await assert.rejects(createRoutePlan(model.publicModelId), /snapshot boom/);
  } finally {
    console.error = originalError;
  }
});

test('1D: an unknown id is answered from the snapshot after the first load', async () => {
  process.env.ROUTER_CACHE_TTL_MS = '30000';
  let loads = 0;
  const model = seamModel({ id: 'seam-known-model', publicModelId: 'seam-known-model' });
  setRouterSnapshotLoaderForTests(async () => {
    loads += 1;
    return { models: [model], providers: [], pool: [], modelPools: [] };
  });
  invalidateRouterCache();

  assert.equal((await createRoutePlan(model.publicModelId)).kind, 'ok');
  assert.equal(loads, 1);

  for (let i = 0; i < 25; i += 1) {
    assert.deepEqual(await createRoutePlan(`unknown-${i}`), { kind: 'not_found' });
  }
  assert.equal(loads, 1, 'unknown ids never query the database after the first load');
});

test('1D: credentials never appear on the plan or in logs', async () => {
  const secret = 'sk-router-1d-plain-secret-7c1d';
  process.env.PROVIDER_ENC_KEY = 'a'.repeat(64);
  const encrypted = encrypt(secret);
  const provider = await mkProvider({ encryptedCredentials: encrypted, credentialReference: null });
  const model = await mkModel(provider.id, { providerModelId: 'secret/upstream' });

  const logs: unknown[][] = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  console.log = (...args: unknown[]) => logs.push(args);
  console.warn = (...args: unknown[]) => logs.push(args);
  console.error = (...args: unknown[]) => logs.push(args);

  try {
    const plan = requirePlan(await createRoutePlan(model.publicModelId));
    const route = await plan.next();
    assert.equal(route?.credential, secret, 'the route still carries the credential for dispatch');

    const serializedPlan = JSON.stringify(plan);
    assert.equal(serializedPlan.includes(secret), false);
    assert.equal(serializedPlan.includes(encrypted), false);
    assert.equal(serializedPlan.includes('credential'), false);

    const serializedLogs = logs.map((args) => args.map(String).join(' ')).join('\n');
    assert.equal(serializedLogs.includes(secret), false);
    assert.equal(serializedLogs.includes(encrypted), false);
  } finally {
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
  }
});

test('1D: CB_LAST_RESORT probes the earliest-reopening circuit once', async () => {
  delete process.env.POOL_ENABLED;
  const provider = await mkProvider();
  const model = await mkModel(provider.id, { providerModelId: 'last-resort/upstream' });
  await recordFailure(provider.id, 'last-resort/upstream');
  await recordFailure(provider.id, 'last-resort/upstream');

  delete process.env.CB_LAST_RESORT;
  const blocked = requirePlan(await createRoutePlan(model.publicModelId));
  assert.equal(await blocked.next(), null);
  assert.ok((blocked.retryAfterMs() ?? 0) > 0);

  process.env.CB_LAST_RESORT = 'true';
  invalidateRouterCache();
  const probe = requirePlan(await createRoutePlan(model.publicModelId));
  const route = await probe.next();
  assert.ok(route);
  assert.equal(route?.providerModelId, 'last-resort/upstream');
  assert.equal(route?.attemptIndex, 0);
  assert.equal(route?.isUsingFallback, false);
  assert.equal(route?.isTrial, false);
  assert.equal(await probe.next(), null, 'the probe is returned at most once');

  // No candidates at all: last resort has nothing to probe.
  const disabledProvider = await mkProvider({ status: 'disabled' });
  const emptyModel = await mkModel(disabledProvider.id);
  invalidateRouterCache();
  const emptyPlan = requirePlan(await createRoutePlan(emptyModel.publicModelId));
  assert.equal(emptyPlan.candidateCount, 0);
  assert.equal(await emptyPlan.next(), null);
});

test('1D: RoutePlan keeps the model-level contract stable', async () => {
  process.env.POOL_ENABLED = 'true';
  const provider = await mkProvider();
  const model = await mkModel(provider.id, {
    contextLength: 32768,
    inputCreditsPer1m: 321,
    outputCreditsPer1m: 654,
  });
  await mkPool(model.id, provider.id, { providerModelId: 'contract/upstream' });

  const plan = requirePlan(await createRoutePlan(model.publicModelId));
  assert.equal(plan.modelId, model.id);
  assert.equal(plan.contextLength, 32768);
  assert.deepEqual(plan.pricing, { inputCreditsPer1m: 321, outputCreditsPer1m: 654, cachedInputCreditsPer1m: null });
  assert.equal(plan.deprecationWarning, null);

  const route: ResolvedRoute | null = await plan.next();
  assert.ok(route);
  assert.equal(route?.modelId, plan.modelId);
  assert.equal(route?.contextLength, plan.contextLength);
  assert.deepEqual(route?.pricing, plan.pricing);
  assert.equal(route?.upstreamPricing, null);
});

// ── Phase 2: pool alias routing and no-loss rules ──────────────────────────────

test('Phase2: active pool slug builds a case-insensitive pool plan with member metadata', async () => {
  const provider = seamProvider('phase2-slug-p');
  const member = seamModel({
    id: 'phase2-slug-member',
    publicModelId: 'phase2-slug-member-public',
    providerId: provider.id,
    poolId: 'phase2-slug-pool-id',
    contextLength: 16384,
    providerCostInputPer1m: 50,
    providerCostOutputPer1m: 100,
  });
  const source: RouterSnapshotSource = {
    models: [member],
    providers: [provider],
    pool: [seamPool({ id: 'phase2-slug-entry', modelId: member.id, providerId: provider.id, providerModelId: 'up/member' })],
    modelPools: [
      seamModelPool({
        id: 'phase2-slug-pool-id',
        slug: 'fast-chat',
        inputCreditsPer1m: 1000,
        outputCreditsPer1m: 2000,
        maxAttempts: 6,
      }),
    ],
  };
  setRouterSnapshotLoaderForTests(async () => source);
  invalidateRouterCache();

  const plan = requirePlan(await createRoutePlan('FAST-CHAT', { rng: () => 0 }));
  assert.equal(plan.modelId, null);
  assert.equal(plan.poolId, 'phase2-slug-pool-id');
  assert.equal(plan.poolSlug, 'fast-chat');
  assert.deepEqual(plan.pricing, { inputCreditsPer1m: 1000, outputCreditsPer1m: 2000, cachedInputCreditsPer1m: null });
  assert.equal(plan.contextLength, 16384);
  assert.equal(plan.maxAttempts, 6);
  assert.equal(plan.candidateCount, 1);

  const route = await plan.next();
  assert.ok(route);
  assert.equal(route.modelId, member.id);
  assert.equal(route.servedPublicModelId, member.publicModelId);
  assert.equal(route.poolId, 'phase2-slug-pool-id');
  assert.deepEqual(route.pricing, plan.pricing);
  assert.equal(route.contextLength, 16384);
  assert.deepEqual(route.upstreamPricing, { inputCreditsPer1m: 50, outputCreditsPer1m: 100, cachedInputCreditsPer1m: 50 });
});

test('Phase2: a model public id wins over a pool slug; an inactive or unknown pool slug is not_found', async () => {
  const provider = seamProvider('phase2-collide-p');
  const model = seamModel({
    id: 'phase2-collide-model',
    publicModelId: 'shared-alias',
    providerId: provider.id,
    inputCreditsPer1m: 333,
    outputCreditsPer1m: 444,
  });
  const source: RouterSnapshotSource = {
    models: [model],
    providers: [provider],
    pool: [],
    modelPools: [
      seamModelPool({ id: 'phase2-collide-pool', slug: 'shared-alias' }),
      seamModelPool({ id: 'phase2-inactive-pool', slug: 'inactive-pool', status: 'inactive' }),
    ],
  };
  setRouterSnapshotLoaderForTests(async () => source);
  invalidateRouterCache();

  const modelPlan = requirePlan(await createRoutePlan('shared-alias', { rng: () => 0 }));
  assert.equal(modelPlan.poolId, null);
  assert.equal(modelPlan.modelId, model.id);
  assert.equal(modelPlan.maxAttempts, undefined);
  const route = await modelPlan.next();
  assert.equal(route?.servedPublicModelId, 'shared-alias');
  assert.equal(route?.poolId, null);

  assert.deepEqual(await createRoutePlan('inactive-pool'), { kind: 'not_found' });
  assert.deepEqual(await createRoutePlan('no-such-pool'), { kind: 'not_found' });
});

test('Phase2: pool cost rule excludes unknown, half-set entry cost, and above-limit candidates; floor off uses pool price', async () => {
  const provider = seamProvider('phase2-cost-p');
  const member = (
    id: string,
    poolId: string,
    overrides: Partial<RouterModelSource> = {},
  ) =>
    seamModel({
      id,
      publicModelId: `${id}-public`,
      providerId: provider.id,
      poolId,
      providerCostInputPer1m: 50,
      providerCostOutputPer1m: 100,
      ...overrides,
    });
  const floorOnPool = seamModelPool({
    id: 'phase2-cost-floor-on',
    slug: 'floor-on',
    displayName: 'Floor on',
    inputCreditsPer1m: 1000,
    outputCreditsPer1m: 2000,
  });
  const floorOffPool = seamModelPool({
    id: 'phase2-cost-floor-off',
    slug: 'floor-off',
    displayName: 'Floor off',
    inputCreditsPer1m: 1000,
    outputCreditsPer1m: 2000,
    floorEnabled: false,
  });
  const members: RouterModelSource[] = [
    member('m-unknown', floorOnPool.id, { providerCostInputPer1m: null, providerCostOutputPer1m: null }),
    member('m-half', floorOnPool.id, { providerCostInputPer1m: 500, providerCostOutputPer1m: 800 }),
    member('m-above-floor', floorOnPool.id, { providerCostInputPer1m: 900, providerCostOutputPer1m: 1000 }),
    member('m-at-limit', floorOnPool.id, { providerCostInputPer1m: 850, providerCostOutputPer1m: 1700 }),
    member('m-override-above', floorOnPool.id, { providerCostInputPer1m: 500, providerCostOutputPer1m: 800 }),
    member('m-override-kept', floorOnPool.id, { providerCostInputPer1m: 500, providerCostOutputPer1m: 800 }),
    member('m-off-below-price', floorOffPool.id, { providerCostInputPer1m: 900, providerCostOutputPer1m: 1000 }),
    member('m-off-above-price', floorOffPool.id, { providerCostInputPer1m: 1100, providerCostOutputPer1m: 1000 }),
  ];
  const entries: RouterPoolSource[] = [
    ...members.map((row) =>
      seamPool({
        id: `entry-${row.id}`,
        modelId: row.id,
        providerId: provider.id,
        providerModelId: `up/${row.id}`,
        ...(row.id === 'm-half' ? { costInputPer1m: 400, costOutputPer1m: null } : {}),
        ...(row.id === 'm-override-above' ? { costInputPer1m: 900, costOutputPer1m: 1000 } : {}),
        ...(row.id === 'm-override-kept' ? { costInputPer1m: 600, costOutputPer1m: 700 } : {}),
      }),
    ),
  ];
  const source: RouterSnapshotSource = {
    models: members,
    providers: [provider],
    pool: entries,
    modelPools: [floorOnPool, floorOffPool],
  };
  setRouterSnapshotLoaderForTests(async () => source);
  invalidateRouterCache();

  const logs: unknown[][] = [];
  const originalInfo = console.info;
  console.info = (...args: unknown[]) => logs.push(args);
  try {
    const floorOn = requirePlan(await createRoutePlan('floor-on', { rng: () => 0 }));
    const floorOff = requirePlan(await createRoutePlan('floor-off', { rng: () => 0 }));
    const logCountAfterPlans = logs.length;
    const floorOnRoutes = await collectRoutes(floorOn);
    const floorOffRoutes = await collectRoutes(floorOff);
    assert.equal(logs.length, logCountAfterPlans, 'exclusions are logged once per plan, not on next()');

    assert.deepEqual(
      floorOnRoutes.map((route) => route.modelId).sort(),
      ['m-at-limit', 'm-override-kept'],
    );
    assert.deepEqual(floorOffRoutes.map((route) => route.modelId), ['m-off-below-price']);
    assert.equal(floorOn.candidateCount, 2);
    assert.equal(floorOff.candidateCount, 1);

    const exclusions = logs
      .filter((args) => args[0] === '[metrics] pool_member_excluded')
      .map((args) => args[1] as { poolId: string; modelId: string; reason: string });
    const key = (entry: { modelId: string; reason: string }) => `${entry.modelId}:${entry.reason}`;
    assert.ok(exclusions.some((entry) => key(entry) === 'm-unknown:cost_unknown' && entry.poolId === floorOnPool.id));
    assert.ok(exclusions.some((entry) => key(entry) === 'm-half:cost_unknown' && entry.poolId === floorOnPool.id));
    assert.ok(exclusions.some((entry) => key(entry) === 'm-above-floor:cost_above_limit' && entry.poolId === floorOnPool.id));
    assert.ok(exclusions.some((entry) => key(entry) === 'm-override-above:cost_above_limit' && entry.poolId === floorOnPool.id));
    assert.ok(exclusions.some((entry) => key(entry) === 'm-off-above-price:cost_above_limit' && entry.poolId === floorOffPool.id));
  } finally {
    console.info = originalInfo;
  }
});

test('Phase2: pool context filter drops short members and marks an all-context drop promptTooLong', async () => {
  const provider = seamProvider('phase2-context-p');
  const member = (id: string, contextLength: number) =>
    seamModel({
      id,
      publicModelId: `${id}-public`,
      providerId: provider.id,
      poolId: 'phase2-context-pool',
      contextLength,
      providerCostInputPer1m: 50,
      providerCostOutputPer1m: 100,
    });
  const pool = seamModelPool({ id: 'phase2-context-pool', slug: 'context-pool', inputCreditsPer1m: 1000, outputCreditsPer1m: 2000 });
  const short = member('m-short', 1000);
  const long = member('m-long', 5000);
  const source: RouterSnapshotSource = {
    models: [short, long],
    providers: [provider],
    pool: [short, long].map((row) =>
      seamPool({ id: `entry-${row.id}`, modelId: row.id, providerId: provider.id, providerModelId: `up/${row.id}` }),
    ),
    modelPools: [pool],
  };
  setRouterSnapshotLoaderForTests(async () => source);
  invalidateRouterCache();

  const logs: unknown[][] = [];
  const originalInfo = console.info;
  console.info = (...args: unknown[]) => logs.push(args);
  try {
    const fits = requirePlan(await createRoutePlan('context-pool', { rng: () => 0, promptTokens: 2000 }));
    const fitsRoutes = await collectRoutes(fits);
    assert.deepEqual(fitsRoutes.map((route) => route.modelId), ['m-long']);
    assert.equal(fits.contextLength, 5000);
    assert.equal(fits.promptTooLong, false);

    const tooLong = requirePlan(await createRoutePlan('context-pool', { rng: () => 0, promptTokens: 6000 }));
    assert.equal(tooLong.candidateCount, 0);
    assert.equal(tooLong.promptTooLong, true);
    assert.equal(await tooLong.next(), null);

    const contextLogs = logs.filter((args) => args[0] === '[metrics] pool_member_excluded' && (args[1] as { reason: string }).reason === 'context');
    assert.ok(contextLogs.some((args) => (args[1] as { modelId: string }).modelId === short.id));
    assert.ok(contextLogs.some((args) => (args[1] as { modelId: string }).modelId === long.id));
  } finally {
    console.info = originalInfo;
  }
});

test('Phase2: mixed pool marks promptTooLong when a cost-excluded member leaves one cost-eligible member dropped by context', async () => {
  const provider = seamProvider('phase2-mixed-p');
  const pool = seamModelPool({
    id: 'phase2-mixed-pool',
    slug: 'mixed-pool',
    inputCreditsPer1m: 1000,
    outputCreditsPer1m: 2000,
  });
  const costEligibleShort = seamModel({
    id: 'phase2-mixed-short',
    publicModelId: 'phase2-mixed-short-public',
    providerId: provider.id,
    poolId: pool.id,
    contextLength: 1000,
    providerCostInputPer1m: 50,
    providerCostOutputPer1m: 100,
  });
  const costExcludedLong = seamModel({
    id: 'phase2-mixed-costly',
    publicModelId: 'phase2-mixed-costly-public',
    providerId: provider.id,
    poolId: pool.id,
    contextLength: 5000,
    providerCostInputPer1m: 900,
    providerCostOutputPer1m: 1000,
  });
  const source: RouterSnapshotSource = {
    models: [costEligibleShort, costExcludedLong],
    providers: [provider],
    pool: [costEligibleShort, costExcludedLong].map((row) =>
      seamPool({
        id: `entry-${row.id}`,
        modelId: row.id,
        providerId: provider.id,
        providerModelId: `up/${row.id}`,
      }),
    ),
    modelPools: [pool],
  };
  setRouterSnapshotLoaderForTests(async () => source);
  invalidateRouterCache();

  const plan = requirePlan(await createRoutePlan('mixed-pool', { promptTokens: 2000, rng: () => 0 }));
  assert.equal(plan.candidateCount, 0);
  assert.equal(plan.promptTooLong, true);
  assert.equal(await plan.next(), null);
});

test('Phase2: pool tools request with no tools-capable member carries unsupportedCapabilities', async () => {
  const provider = seamProvider('phase2-no-tools-p');
  const member = seamModel({
    id: 'phase2-no-tools',
    publicModelId: 'phase2-no-tools-public',
    providerId: provider.id,
    poolId: 'phase2-no-tools-pool',
    providerCostInputPer1m: 50,
    providerCostOutputPer1m: 100,
  });
  const source: RouterSnapshotSource = {
    models: [member],
    providers: [provider],
    pool: [
      seamPool({
        id: 'entry-phase2-no-tools',
        modelId: member.id,
        providerId: provider.id,
        providerModelId: 'up/no-tools',
        supportsTools: false,
      }),
    ],
    modelPools: [seamModelPool({ id: 'phase2-no-tools-pool', slug: 'no-tools-pool', inputCreditsPer1m: 1000, outputCreditsPer1m: 2000 })],
  };
  setRouterSnapshotLoaderForTests(async () => source);
  invalidateRouterCache();

  const plan = requirePlan(
    await createRoutePlan('no-tools-pool', { requiredCapabilities: ['tools'], rng: () => 0 }),
  );
  assert.equal(plan.candidateCount, 0);
  assert.deepEqual(plan.unsupportedCapabilities, ['tools']);
  assert.equal(plan.promptTooLong, false);
});

test('Phase2: pool primary/overflow levels round-robin across models and keep weight 0 last', async () => {
  const providerA = seamProvider('phase2-order-a');
  const providerB = seamProvider('phase2-order-b');
  const make = (id: string, poolWeight: number) =>
    seamModel({
      id,
      publicModelId: `${id}-public`,
      providerId: providerA.id,
      poolId: 'phase2-order-pool',
      poolWeight,
      providerCostInputPer1m: 50,
      providerCostOutputPer1m: 100,
    });
  const modelA = make('m-a', 100);
  const modelB = make('m-b', 100);
  const modelC = make('m-c', 0);
  const entry = (id: string, modelId: string, providerId: string, providerModelId: string, priority: number) =>
    seamPool({ id, modelId, providerId, providerModelId, priority });
  const pool = seamModelPool({
    id: 'phase2-order-pool',
    slug: 'order-pool',
    inputCreditsPer1m: 1000,
    outputCreditsPer1m: 2000,
    maxAttempts: 8,
  });
  const source: RouterSnapshotSource = {
    models: [modelA, modelB, modelC],
    providers: [providerA, providerB],
    pool: [
      entry('a1', modelA.id, providerA.id, 'a1', 1),
      entry('a2', modelA.id, providerB.id, 'a2', 2),
      entry('b1', modelB.id, providerA.id, 'b1', 1),
      entry('b2', modelB.id, providerB.id, 'b2', 2),
      entry('c1', modelC.id, providerA.id, 'c1', 1),
    ],
    modelPools: [pool],
  };
  setRouterSnapshotLoaderForTests(async () => source);
  invalidateRouterCache();

  const plan = requirePlan(await createRoutePlan('order-pool', { rng: () => 0 }));
  const routes = await collectRoutes(plan);
  assert.deepEqual(
    routes.map((route) => route.providerModelId),
    ['a1', 'b1', 'a2', 'b2', 'c1'],
    'primary models round-robin (attempt 2 is another model); weight-0 overflow comes strictly after',
  );
  assert.deepEqual(
    routes.map((route) => route.modelId),
    [modelA.id, modelB.id, modelA.id, modelB.id, modelC.id],
  );
});

test('Phase2: routableModelIds lists an active pool slug only when it has an eligible candidate', async () => {
  const provider = seamProvider('phase2-routable-p');
  const goodMember = seamModel({
    id: 'phase2-routable-good',
    publicModelId: 'phase2-routable-good-public',
    providerId: provider.id,
    poolId: 'phase2-routable-good-pool',
    providerCostInputPer1m: 50,
    providerCostOutputPer1m: 100,
  });
  const badMember = seamModel({
    id: 'phase2-routable-bad',
    publicModelId: 'phase2-routable-bad-public',
    providerId: provider.id,
    poolId: 'phase2-routable-bad-pool',
    providerCostInputPer1m: null,
    providerCostOutputPer1m: null,
  });
  const source: RouterSnapshotSource = {
    models: [goodMember, badMember],
    providers: [provider],
    pool: [goodMember, badMember].map((row) =>
      seamPool({ id: `entry-${row.id}`, modelId: row.id, providerId: provider.id, providerModelId: `up/${row.id}` }),
    ),
    modelPools: [
      seamModelPool({ id: 'phase2-routable-good-pool', slug: 'routable-good', inputCreditsPer1m: 1000, outputCreditsPer1m: 2000 }),
      seamModelPool({ id: 'phase2-routable-bad-pool', slug: 'routable-bad', inputCreditsPer1m: 1000, outputCreditsPer1m: 2000 }),
      seamModelPool({ id: 'phase2-routable-inactive-pool', slug: 'routable-inactive', status: 'inactive' }),
    ],
  };
  setRouterSnapshotLoaderForTests(async () => source);
  invalidateRouterCache();

  const { ids } = await routableModelIds();
  assert.equal(ids.has('routable-good'), true);
  assert.equal(ids.has('routable-bad'), false);
  assert.equal(ids.has('routable-inactive'), false);
});

test('Phase2: vision requests round-robin all vision model providers before any text-only model; no allowance means text-only', async () => {
  const provider = seamProvider('phase2-vision-p');
  const providerB = seamProvider('phase2-vision-p2');
  const textOnlyModel = seamModel({
    id: 'phase2-vision-no-allowance',
    publicModelId: 'phase2-vision-no-allowance-public',
    providerId: provider.id,
    poolId: 'phase2-vision-pool',
    capabilities: ['vision'],
    imageTokenAllowance: null,
    providerCostInputPer1m: 50,
    providerCostOutputPer1m: 100,
  });
  const visionModel = seamModel({
    id: 'phase2-vision-allowed',
    publicModelId: 'phase2-vision-allowed-public',
    providerId: provider.id,
    poolId: 'phase2-vision-pool',
    capabilities: ['vision'],
    imageTokenAllowance: 1000,
    providerCostInputPer1m: 50,
    providerCostOutputPer1m: 100,
  });
  const source: RouterSnapshotSource = {
    models: [textOnlyModel, visionModel],
    providers: [provider, providerB],
    pool: [
      seamPool({
        id: 'entry-phase2-vision-text',
        modelId: textOnlyModel.id,
        providerId: provider.id,
        providerModelId: 'up/text',
        supportsVision: true,
      }),
      seamPool({
        id: 'entry-phase2-vision-1',
        modelId: visionModel.id,
        providerId: provider.id,
        providerModelId: 'up/vision-1',
        priority: 1,
        supportsVision: true,
      }),
      seamPool({
        id: 'entry-phase2-vision-2',
        modelId: visionModel.id,
        providerId: providerB.id,
        providerModelId: 'up/vision-2',
        priority: 2,
        supportsVision: true,
      }),
    ],
    modelPools: [
      seamModelPool({
        id: 'phase2-vision-pool',
        slug: 'vision-pool',
        inputCreditsPer1m: 1000,
        outputCreditsPer1m: 2000,
      }),
    ],
  };
  setRouterSnapshotLoaderForTests(async () => source);
  invalidateRouterCache();

  const plan = requirePlan(
    await createRoutePlan('vision-pool', { requiredCapabilities: ['vision'], rng: () => 0 }),
  );
  assert.equal(plan.maxImageTokenAllowance, 1000);
  const routes = await collectRoutes(plan);
  assert.deepEqual(
    routes.map((route) => route.providerModelId),
    ['up/vision-1', 'up/vision-2', 'up/text'],
    'the vision model second provider runs before any text-only model',
  );
  assert.deepEqual(
    routes.map((route) => route.modelId),
    [visionModel.id, visionModel.id, textOnlyModel.id],
  );
  assert.deepEqual(routes.map((route) => route.supportsVision), [true, true, false]);
});


test('Phase3: cached cost participates in pool no-loss, override rules and correction-5 incomplete override edge', async () => {
  const provider = seamProvider('phase3-cached-p');
  const pool = seamModelPool({
    id: 'phase3-cached-pool',
    slug: 'cached-pool',
    inputCreditsPer1m: 1000,
    outputCreditsPer1m: 2000,
    cachedInputCreditsPer1m: 800,
    floorEnabled: false,
  });
  const makeMember = (id: string, overrides: Partial<RouterModelSource> = {}) =>
    seamModel({
      id,
      publicModelId: `${id}-public`,
      providerId: provider.id,
      poolId: pool.id,
      providerCostInputPer1m: 600,
      providerCostOutputPer1m: 900,
      providerCostCachedInputPer1m: 500,
      ...overrides,
    });
  const excludedCachedAbove = makeMember('p3-cached-high');
  const entryOverrideKnown = makeMember('p3-cached-entry');
  const entryCachedIncompleteAllModelCosts = makeMember('p3-cached-ignore');
  const entryCachedIncompleteUnknownModel = makeMember('p3-cached-unknown', {
    providerCostInputPer1m: 600,
    providerCostOutputPer1m: 900,
    providerCostCachedInputPer1m: null,
  });
  const source: RouterSnapshotSource = {
    models: [
      excludedCachedAbove,
      entryOverrideKnown,
      entryCachedIncompleteAllModelCosts,
      entryCachedIncompleteUnknownModel,
    ],
    providers: [provider],
    pool: [
      seamPool({
        id: 'entry-p3-high',
        modelId: excludedCachedAbove.id,
        providerId: provider.id,
        providerModelId: 'up/p3-high',
        costInputPer1m: 700,
        costOutputPer1m: 1200,
        costCachedInputPer1m: 900,
      }),
      seamPool({
        id: 'entry-p3-override',
        modelId: entryOverrideKnown.id,
        providerId: provider.id,
        providerModelId: 'up/p3-override',
        costInputPer1m: 700,
        costOutputPer1m: 1200,
        costCachedInputPer1m: null,
      }),
      seamPool({
        id: 'entry-p3-ignore',
        modelId: entryCachedIncompleteAllModelCosts.id,
        providerId: provider.id,
        providerModelId: 'up/p3-ignore',
        costCachedInputPer1m: 400,
      }),
      seamPool({
        id: 'entry-p3-unknown',
        modelId: entryCachedIncompleteUnknownModel.id,
        providerId: provider.id,
        providerModelId: 'up/p3-unknown',
        costCachedInputPer1m: 400,
      }),
    ],
    modelPools: [pool],
  };
  setRouterSnapshotLoaderForTests(async () => source);
  invalidateRouterCache();

  const plan = requirePlan(await createRoutePlan('cached-pool', { rng: () => 0 }));
  assert.deepEqual(plan.pricing, {
    inputCreditsPer1m: 1000,
    outputCreditsPer1m: 2000,
    cachedInputCreditsPer1m: 800,
  });
  const routes = await collectRoutes(plan);
  assert.deepEqual(
    routes.map((route) => route.modelId).sort(),
    [entryOverrideKnown.id, entryCachedIncompleteAllModelCosts.id].sort(),
    'cached cost above pool cached limit is excluded; incomplete override with model cached cost is kept; without model cached cost is excluded',
  );
  const overrideRoute = routes.find((route) => route.modelId === entryOverrideKnown.id)!;
  assert.equal(overrideRoute.upstreamPricing?.cachedInputCreditsPer1m, 700);
  const ignoreRoute = routes.find((route) => route.modelId === entryCachedIncompleteAllModelCosts.id)!;
  assert.equal(ignoreRoute.upstreamPricing?.cachedInputCreditsPer1m, 500);
});


// ── Phase 4: share cap and sticky routing ─────────────────────────────────────

test('Phase4: over-cap member moves to overflow only after share_min_sample and is never excluded', async () => {
  const store = createMemoryPoolStateStore();
  setPoolStateStoreForTests(store);
  try {
    const provider = seamProvider('phase4-share-p');
    const pool = seamModelPool({
      id: 'phase4-share-pool',
      slug: 'share-pool',
      inputCreditsPer1m: 1000,
      outputCreditsPer1m: 2000,
      shareWindowMinutes: 10,
      shareMinSample: 4,
    });
    const memberA = seamModel({
      id: 'phase4-share-a',
      publicModelId: 'phase4-share-a-public',
      providerId: provider.id,
      poolId: pool.id,
      poolWeight: 100,
      poolMaxShareBps: 5000,
      providerCostInputPer1m: 50,
      providerCostOutputPer1m: 100,
    });
    const memberB = seamModel({
      id: 'phase4-share-b',
      publicModelId: 'phase4-share-b-public',
      providerId: provider.id,
      poolId: pool.id,
      poolWeight: 100,
      providerCostInputPer1m: 50,
      providerCostOutputPer1m: 100,
    });
    const source: RouterSnapshotSource = {
      models: [memberA, memberB],
      providers: [provider],
      pool: [memberA, memberB].map((row) =>
        seamPool({
          id: `entry-${row.id}`,
          modelId: row.id,
          providerId: provider.id,
          providerModelId: `up/${row.id}`,
        }),
      ),
      modelPools: [pool],
    };
    setRouterSnapshotLoaderForTests(async () => source);
    invalidateRouterCache();

    await recordPoolShareServe({ poolId: pool.id, modelId: memberA.id, shareWindowMinutes: pool.shareWindowMinutes });
    await recordPoolShareServe({ poolId: pool.id, modelId: memberA.id, shareWindowMinutes: pool.shareWindowMinutes });
    await recordPoolShareServe({ poolId: pool.id, modelId: memberB.id, shareWindowMinutes: pool.shareWindowMinutes });

    const belowSample = requirePlan(await createRoutePlan('share-pool', { rng: () => 0 }));
    assert.deepEqual((await collectRoutes(belowSample)).map((route) => route.modelId), [memberA.id, memberB.id]);

    await recordPoolShareServe({ poolId: pool.id, modelId: memberA.id, shareWindowMinutes: pool.shareWindowMinutes });
    const overCap = requirePlan(await createRoutePlan('share-pool', { rng: () => 0 }));
    assert.equal(overCap.candidateCount, 2);
    assert.deepEqual(
      (await collectRoutes(overCap)).map((route) => route.modelId),
      [memberB.id, memberA.id],
      'over-cap A moves to overflow after primary B, but is still present',
    );

    const stickyKey = 'sticky:phase4-share-pool:key:s:overcap';
    await writeStickyModel(stickyKey, memberA.id, 60);
    const overCapSticky = requirePlan(await createRoutePlan('share-pool', { rng: () => 0, stickyKey }));
    assert.deepEqual((await collectRoutes(overCapSticky)).map((route) => route.modelId), [memberB.id, memberA.id]);
  } finally {
    setPoolStateStoreForTests(null);
  }
});

test('Phase4: sticky model goes first; ignored when excluded from no-loss and kept behind vision class', async () => {
  const store = createMemoryPoolStateStore();
  setPoolStateStoreForTests(store);
  try {
    const provider = seamProvider('phase4-sticky-p');
    const pool = seamModelPool({
      id: 'phase4-sticky-pool',
      slug: 'sticky-pool',
      inputCreditsPer1m: 1000,
      outputCreditsPer1m: 2000,
    });
    const memberA = seamModel({
      id: 'phase4-sticky-a',
      publicModelId: 'phase4-sticky-a-public',
      providerId: provider.id,
      poolId: pool.id,
      providerCostInputPer1m: 50,
      providerCostOutputPer1m: 100,
    });
    const memberB = seamModel({
      id: 'phase4-sticky-b',
      publicModelId: 'phase4-sticky-b-public',
      providerId: provider.id,
      poolId: pool.id,
      providerCostInputPer1m: 50,
      providerCostOutputPer1m: 100,
    });
    const excluded = seamModel({
      id: 'phase4-sticky-excluded',
      publicModelId: 'phase4-sticky-excluded-public',
      providerId: provider.id,
      poolId: pool.id,
      providerCostInputPer1m: null,
      providerCostOutputPer1m: null,
    });
    const source: RouterSnapshotSource = {
      models: [memberA, memberB, excluded],
      providers: [provider],
      pool: [memberA, memberB, excluded].map((row) =>
        seamPool({
          id: `entry-${row.id}`,
          modelId: row.id,
          providerId: provider.id,
          providerModelId: `up/${row.id}`,
        }),
      ),
      modelPools: [pool],
    };
    setRouterSnapshotLoaderForTests(async () => source);
    invalidateRouterCache();

    const stickyKey = 'sticky:phase4-sticky-pool:key:s:first';
    await writeStickyModel(stickyKey, memberB.id, 60);
    const plan = requirePlan(await createRoutePlan('sticky-pool', { rng: () => 0, stickyKey }));
    assert.deepEqual((await collectRoutes(plan)).map((route) => route.modelId), [memberB.id, memberA.id]);

    const excludedKey = 'sticky:phase4-sticky-pool:key:s:excluded';
    await writeStickyModel(excludedKey, excluded.id, 60);
    const planExcluded = requirePlan(await createRoutePlan('sticky-pool', { rng: () => 0, stickyKey: excludedKey }));
    const excludedRoutes = await collectRoutes(planExcluded);
    assert.deepEqual(excludedRoutes.map((route) => route.modelId), [memberA.id, memberB.id]);
    assert.equal(excludedRoutes.some((route) => route.modelId === excluded.id), false);

    // Vision ordering stays intact; sticky only reorders within the text-only class.
    const visionPool = seamModelPool({
      id: 'phase4-vision-pool',
      slug: 'phase4-vision-pool',
      inputCreditsPer1m: 1000,
      outputCreditsPer1m: 2000,
    });
    const visionModel = seamModel({
      id: 'phase4-vision-v',
      publicModelId: 'phase4-vision-v-public',
      providerId: provider.id,
      poolId: visionPool.id,
      poolWeight: 100,
      imageTokenAllowance: 1000,
      providerCostInputPer1m: 50,
      providerCostOutputPer1m: 100,
    });
    const textOne = seamModel({
      id: 'phase4-vision-t1',
      publicModelId: 'phase4-vision-t1-public',
      providerId: provider.id,
      poolId: visionPool.id,
      poolWeight: 100,
      providerCostInputPer1m: 50,
      providerCostOutputPer1m: 100,
    });
    const textTwo = seamModel({
      id: 'phase4-vision-t2',
      publicModelId: 'phase4-vision-t2-public',
      providerId: provider.id,
      poolId: visionPool.id,
      poolWeight: 100,
      providerCostInputPer1m: 50,
      providerCostOutputPer1m: 100,
    });
    const visionSource: RouterSnapshotSource = {
      models: [visionModel, textOne, textTwo],
      providers: [provider],
      pool: [
        seamPool({
          id: 'entry-p4-vision-v',
          modelId: visionModel.id,
          providerId: provider.id,
          providerModelId: 'up/p4-v',
          supportsVision: true,
        }),
        seamPool({
          id: 'entry-p4-vision-t1',
          modelId: textOne.id,
          providerId: provider.id,
          providerModelId: 'up/p4-t1',
        }),
        seamPool({
          id: 'entry-p4-vision-t2',
          modelId: textTwo.id,
          providerId: provider.id,
          providerModelId: 'up/p4-t2',
        }),
      ],
      modelPools: [visionPool],
    };
    setRouterSnapshotLoaderForTests(async () => visionSource);
    invalidateRouterCache();
    const visionKey = 'sticky:phase4-vision-pool:key:s:vision';
    await writeStickyModel(visionKey, textTwo.id, 60);
    const visionPlan = requirePlan(
      await createRoutePlan('phase4-vision-pool', {
        rng: () => 0,
        stickyKey: visionKey,
        requiredCapabilities: ['vision'],
      }),
    );
    assert.deepEqual(
      (await collectRoutes(visionPlan)).map((route) => route.modelId),
      [visionModel.id, textTwo.id, textOne.id],
      'vision-capable model stays first; sticky text-only model is first within its own class',
    );
  } finally {
    setPoolStateStoreForTests(null);
  }
});


test('Phase4: model requests make zero pool-state store calls; sticky_ttl_seconds=0 skips sticky reads', async () => {
  const calls = { getMany: 0, incrementMany: 0, getOne: 0, setOne: 0 };
  const spy: PoolStateStore = {
    async getMany() {
      calls.getMany += 1;
      return [];
    },
    async incrementMany() {
      calls.incrementMany += 1;
    },
    async getOne() {
      calls.getOne += 1;
      return null;
    },
    async setOne() {
      calls.setOne += 1;
    },
  };
  setPoolStateStoreForTests(spy);
  try {
    const provider = seamProvider('phase4-zero-p');
    const model = seamModel({
      id: 'phase4-zero-model',
      publicModelId: 'phase4-zero-model-public',
      providerId: provider.id,
    });
    const modelSource: RouterSnapshotSource = {
      models: [model],
      providers: [provider],
      pool: [seamPool({ id: 'entry-phase4-zero-model', modelId: model.id, providerId: provider.id, providerModelId: 'up/zero-model' })],
      modelPools: [],
    };
    setRouterSnapshotLoaderForTests(async () => modelSource);
    invalidateRouterCache();
    const modelPlan = requirePlan(
      await createRoutePlan(model.publicModelId, { rng: () => 0, stickyKey: 'sticky:model:key:s:h' }),
    );
    assert.equal(modelPlan.candidateCount, 1);
    assert.deepEqual(calls, { getMany: 0, incrementMany: 0, getOne: 0, setOne: 0 });

    const pool = seamModelPool({
      id: 'phase4-sticky-zero-pool',
      slug: 'phase4-sticky-zero-pool',
      inputCreditsPer1m: 1000,
      outputCreditsPer1m: 2000,
      stickyTtlSeconds: 0,
    });
    const pooled = seamModel({
      id: 'phase4-sticky-zero-member',
      publicModelId: 'phase4-sticky-zero-member-public',
      providerId: provider.id,
      poolId: pool.id,
      providerCostInputPer1m: 50,
      providerCostOutputPer1m: 100,
    });
    const poolSource: RouterSnapshotSource = {
      models: [pooled],
      providers: [provider],
      pool: [seamPool({ id: 'entry-phase4-sticky-zero', modelId: pooled.id, providerId: provider.id, providerModelId: 'up/zero' })],
      modelPools: [pool],
    };
    setRouterSnapshotLoaderForTests(async () => poolSource);
    invalidateRouterCache();
    const zeroPlan = requirePlan(
      await createRoutePlan('phase4-sticky-zero-pool', {
        rng: () => 0,
        stickyKey: 'sticky:phase4-sticky-zero-pool:key:s:h',
      }),
    );
    assert.equal(zeroPlan.candidateCount, 1);
    assert.equal(calls.getOne, 0, 'sticky_ttl_seconds=0 skips reading sticky state');
    assert.equal(calls.getMany, 0, 'pool without share caps skips share reads');
  } finally {
    setPoolStateStoreForTests(null);
  }
});
