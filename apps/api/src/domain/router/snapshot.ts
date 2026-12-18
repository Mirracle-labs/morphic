import { db, schema as s } from '@morphic/db';
import { resolveProviderCredentials } from '@morphic/shared/provider-crypto';
import { isPoolEnabled } from '@morphic/shared/model-readiness';
import { normalizeModelId } from '@morphic/shared/models';

// ── Routing snapshot (Pooling Phase 1D / 1G) ──────────────────────────────────
//
// One module-level snapshot holds every model (including `inactive`, so 404 and
// 503 can be told apart), every provider and every pool row. A refresh costs at
// most 3 queries, issued in parallel. The hot path never touches the database:
// unknown ids, deprecation aliases, candidate lists and circuit peeks are all
// resolved in memory.
//
// Decrypted credentials live in a module-private Map for the snapshot's
// lifetime. They are never attached to the snapshot, the plan or anything that
// may be logged or serialized.

export interface RouterModelSource {
  id: string;
  providerId: string;
  publicModelId: string;
  providerModelId: string;
  contextLength: number;
  /** Loose capability claims from the legacy model row (Phase 4 fallback). */
  capabilities: string[];
  inputCreditsPer1m: number;
  outputCreditsPer1m: number;
  cachedInputCreditsPer1m: number | null;
  providerCostInputPer1m: number | null;
  providerCostOutputPer1m: number | null;
  providerCostCachedInputPer1m: number | null;
  status: string;
  /** Model-pool membership (Phase 2 routing reads these). Null = not in a pool. */
  poolId: string | null;
  poolWeight: number;
  poolMaxShareBps: number | null;
  imageTokenAllowance: number | null;
  replacementModelAlias: string | null;
  fallbackProviderId: string | null;
}

export interface RouterModelPoolSource {
  id: string;
  slug: string;
  displayName: string;
  description: string | null;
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

export interface RouterProviderSource {
  id: string;
  name: string;
  baseUrl: string;
  encryptedCredentials: string | null;
  credentialReference: string | null;
  status: string;
}

export interface RouterPoolSource {
  id: string;
  modelId: string;
  providerId: string;
  providerModelId: string;
  priority: number;
  weight: number;
  isEnabled: boolean;
  costInputPer1m: number | null;
  costOutputPer1m: number | null;
  costCachedInputPer1m: number | null;
  ttfbTimeoutMs: number | null;
  // Protocol Phase 4 capability matrix.
  supportsTools: boolean;
  supportsParallelTools: boolean;
  supportsReasoning: boolean;
  reasoningEchoRequired: boolean;
  supportsVision: boolean;
  usageInStream: boolean;
  contextLength: number | null;
  maxOutputTokens: number | null;
  apiFormat: 'openai' | 'anthropic';
}

export interface RouterSnapshotSource {
  models: RouterModelSource[];
  providers: RouterProviderSource[];
  pool: RouterPoolSource[];
  /** Pool aliases (model_pools), loaded for Phase 2 routing; not used by 1A route plans. */
  modelPools: RouterModelPoolSource[];
}

export type RouterSnapshotLoader = () => Promise<RouterSnapshotSource>;

export interface RouterSnapshot {
  loadedAt: number;
  byPublicModelId: Map<string, RouterModelSource>;
  byNormalizedModelId: Map<string, RouterModelSource>;
  byModelId: Map<string, RouterModelSource>;
  providers: Map<string, RouterProviderSource>;
  poolByModelId: Map<string, RouterPoolSource[]>;
  modelPools: Map<string, RouterModelPoolSource>;
  /** Active/inactive pool lookup by the same case-insensitive normalization as model ids. */
  modelPoolsByNormalizedSlug: Map<string, RouterModelPoolSource>;
}

const DEFAULT_ROUTER_CACHE_TTL_MS = 30_000;
const STALE_RETRY_BACKOFF_MS = 5_000;

export function routerCacheTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.ROUTER_CACHE_TTL_MS;
  if (!raw) return DEFAULT_ROUTER_CACHE_TTL_MS;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_ROUTER_CACHE_TTL_MS;
}

export function poolEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isPoolEnabled(env);
}

export function lastResortEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CB_LAST_RESORT === 'true';
}

let routerSnapshot: RouterSnapshot | null = null;
let refreshInFlight: Promise<RouterSnapshot> | null = null;
/** After a failed refresh, serve the stale snapshot without retrying until this instant. */
let refreshNotBefore = 0;
/** providerId -> decrypted keys (empty when none). Cleared whenever the snapshot changes. */
export const credentialCache = new Map<string, string[]>();

/** Drop the snapshot and every memoized credential. Tests and future admin tooling. */
export function invalidateRouterCache(): void {
  routerSnapshot = null;
  refreshInFlight = null;
  refreshNotBefore = 0;
  credentialCache.clear();
}

let snapshotLoader: RouterSnapshotLoader = loadSnapshotFromDb;

/**
 * Test seam: replace the raw snapshot source. Does not invalidate the cache —
 * callers decide, so stale-if-error can be exercised. Pass `null` to restore.
 */
export function setRouterSnapshotLoaderForTests(loader: RouterSnapshotLoader | null): void {
  snapshotLoader = loader ?? loadSnapshotFromDb;
}

export async function loadSnapshotFromDb(): Promise<RouterSnapshotSource> {
  const [models, providers, pool, modelPools] = await Promise.all([
    db.select({
      id: s.models.id,
      providerId: s.models.providerId,
      publicModelId: s.models.publicModelId,
      providerModelId: s.models.providerModelId,
      contextLength: s.models.contextLength,
      capabilities: s.models.capabilities,
      inputCreditsPer1m: s.models.inputCreditsPer1m,
      outputCreditsPer1m: s.models.outputCreditsPer1m,
      cachedInputCreditsPer1m: s.models.cachedInputCreditsPer1m,
      providerCostInputPer1m: s.models.providerCostInputPer1m,
      providerCostOutputPer1m: s.models.providerCostOutputPer1m,
      providerCostCachedInputPer1m: s.models.providerCostCachedInputPer1m,
      status: s.models.status,
      poolId: s.models.poolId,
      poolWeight: s.models.poolWeight,
      poolMaxShareBps: s.models.poolMaxShareBps,
      imageTokenAllowance: s.models.imageTokenAllowance,
      replacementModelAlias: s.models.replacementModelAlias,
      fallbackProviderId: s.models.fallbackProviderId,
    }).from(s.models),
    db.select({
      id: s.providers.id,
      name: s.providers.name,
      baseUrl: s.providers.baseUrl,
      encryptedCredentials: s.providers.encryptedCredentials,
      credentialReference: s.providers.credentialReference,
      status: s.providers.status,
    }).from(s.providers),
    db.select({
      id: s.modelProviderPool.id,
      modelId: s.modelProviderPool.modelId,
      providerId: s.modelProviderPool.providerId,
      providerModelId: s.modelProviderPool.providerModelId,
      priority: s.modelProviderPool.priority,
      weight: s.modelProviderPool.weight,
      isEnabled: s.modelProviderPool.isEnabled,
      costInputPer1m: s.modelProviderPool.costInputPer1m,
      costOutputPer1m: s.modelProviderPool.costOutputPer1m,
      costCachedInputPer1m: s.modelProviderPool.costCachedInputPer1m,
      ttfbTimeoutMs: s.modelProviderPool.ttfbTimeoutMs,
      supportsTools: s.modelProviderPool.supportsTools,
      supportsParallelTools: s.modelProviderPool.supportsParallelTools,
      supportsReasoning: s.modelProviderPool.supportsReasoning,
      reasoningEchoRequired: s.modelProviderPool.reasoningEchoRequired,
      supportsVision: s.modelProviderPool.supportsVision,
      usageInStream: s.modelProviderPool.usageInStream,
      contextLength: s.modelProviderPool.contextLength,
      maxOutputTokens: s.modelProviderPool.maxOutputTokens,
      apiFormat: s.modelProviderPool.apiFormat,
    }).from(s.modelProviderPool),
    db.select({
      id: s.modelPools.id,
      slug: s.modelPools.slug,
      displayName: s.modelPools.displayName,
      description: s.modelPools.description,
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
    }).from(s.modelPools),
  ]);

  return { models, providers, pool, modelPools };
}

function buildSnapshot(source: RouterSnapshotSource): RouterSnapshot {
  const byPublicModelId = new Map<string, RouterModelSource>();
  const byNormalizedModelId = new Map<string, RouterModelSource>();
  const byModelId = new Map<string, RouterModelSource>();

  for (const model of source.models) {
    byModelId.set(model.id, model);
    byPublicModelId.set(model.publicModelId, model);
    const normalized = normalizeModelId(model.publicModelId);
    if (!byNormalizedModelId.has(normalized)) byNormalizedModelId.set(normalized, model);
  }

  const poolByModelId = new Map<string, RouterPoolSource[]>();
  for (const entry of source.pool) {
    const list = poolByModelId.get(entry.modelId);
    if (list) list.push(entry);
    else poolByModelId.set(entry.modelId, [entry]);
  }

  const modelPoolsByNormalizedSlug = new Map<string, RouterModelPoolSource>();
  for (const pool of source.modelPools) {
    const normalized = normalizeModelId(pool.slug);
    if (!modelPoolsByNormalizedSlug.has(normalized)) modelPoolsByNormalizedSlug.set(normalized, pool);
  }

  return {
    loadedAt: Date.now(),
    byPublicModelId,
    byNormalizedModelId,
    byModelId,
    providers: new Map(source.providers.map((provider) => [provider.id, provider])),
    poolByModelId,
    modelPools: new Map(source.modelPools.map((pool) => [pool.id, pool])),
    modelPoolsByNormalizedSlug,
  };
}

export async function getSnapshot(): Promise<RouterSnapshot> {
  const now = Date.now();
  if (routerSnapshot && now - routerSnapshot.loadedAt < routerCacheTtlMs()) return routerSnapshot;
  // Stale-if-error: keep serving the previous snapshot during the retry backoff.
  if (routerSnapshot && now < refreshNotBefore) return routerSnapshot;
  if (refreshInFlight) return refreshInFlight;

  const refresh = (async (): Promise<RouterSnapshot> => {
    try {
      const next = buildSnapshot(await snapshotLoader());
      routerSnapshot = next;
      credentialCache.clear();
      refreshNotBefore = 0;
      return next;
    } catch (error) {
      // Never log the source rows: they contain encrypted credentials.
      console.error('[router] routing snapshot refresh failed', {
        name: (error as Error)?.name ?? 'unknown',
      });
      if (routerSnapshot) {
        refreshNotBefore = Date.now() + STALE_RETRY_BACKOFF_MS;
        return routerSnapshot;
      }
      throw error;
    } finally {
      refreshInFlight = null;
    }
  })();

  refreshInFlight = refresh;
  return refresh;
}

export function findModel(
  snapshot: RouterSnapshot,
  publicModelId: string,
): RouterModelSource | null {
  return (
    snapshot.byPublicModelId.get(publicModelId) ??
    snapshot.byNormalizedModelId.get(normalizeModelId(publicModelId)) ??
    null
  );
}

export function credentialsFor(snapshot: RouterSnapshot, providerId: string): string[] {
  const cached = credentialCache.get(providerId);
  if (cached) return cached;
  const provider = snapshot.providers.get(providerId);
  let keys: string[] = [];
  if (provider) {
    try {
      keys = resolveProviderCredentials(provider.encryptedCredentials, provider.credentialReference);
    } catch (error) {
      // Log only the provider id and error name; never the encrypted blob or key material.
      console.error('[router] failed to resolve provider credential', {
        providerId,
        name: (error as Error)?.name ?? 'unknown',
      });
      keys = [];
    }
  }
  credentialCache.set(providerId, keys);
  return keys;
}
