import { createHash } from 'node:crypto';
import { db, schema as s } from '@morphic/db';
import { resolveProviderCredentials } from '@morphic/shared/provider-crypto';
import { isPoolEnabled } from '@morphic/shared/model-readiness';
import { normalizeModelId } from '@morphic/shared/models';
import { exceedsPoolCostLimit, resolvePoolEntryCost } from '@morphic/shared/pool-cost';
import { checkCircuit, getCircuitState } from './circuit-breaker';
import { resolveUpstreamTotalTimeoutMs } from '../lib/infra/redis-store';
import {
  legacyCapabilities,
  supportsRequiredCapabilities,
  supportsRequiredToolChoice,
  type RequiredCapability,
} from './provider-capabilities';
import { clampOutputCap, stripMultiplierParams } from './request-guards';
import {
  isPoolMemberOverShareCap,
  readPoolShareCounts,
  readStickyModel,
} from './pool-state';

export interface ResolvedRoute {
  providerName: string;
  baseUrl: string;
  credential: string | null;
  providerModelId: string;
  /** Served model row id (member model for a pool request, effective model otherwise). */
  modelId: string;
  /** Public id of the served model; sent as X-Morphic-Served-Model. */
  servedPublicModelId: string;
  /** Pool id for pool-slug requests; null for model-id requests. */
  poolId: string | null;
  contextLength: number;
  pricing: {
    inputCreditsPer1m: number;
    outputCreditsPer1m: number;
    cachedInputCreditsPer1m?: number | null;
  };
  /** Provider cost in credits per 1M tokens; null unless both directions are configured. */
  upstreamPricing: {
    inputCreditsPer1m: number;
    outputCreditsPer1m: number;
    cachedInputCreditsPer1m?: number | null;
  } | null;
  providerId: string;
  isUsingFallback: boolean;
  deprecationWarning: string | null;
  /** 0-based position among the routes this plan actually returned (Pooling 1D). */
  attemptIndex: number;
  /** True when this route holds the single half-open trial for its circuit. */
  isTrial: boolean;
  /** How many API keys this route's provider holds; with more than one, a key-level error cools that key only. */
  keyCount: number;
  /** Per-pool-entry time-to-first-byte budget, streaming only (Pooling 1E). */
  ttfbTimeoutMs: number | null;
  // ── Protocol Phase 4 capability matrix ──────────────────────────────────
  supportsTools: boolean;
  supportsParallelTools: boolean;
  supportsReasoning: boolean;
  /** The served entry requires `reasoning_content` on an assistant tool-call turn. */
  reasoningEchoRequired: boolean;
  supportsVision: boolean;
  usageInStream: boolean;
  /** Entry-level output cap; null when not declared. */
  maxOutputTokens: number | null;
  /** Reserved for Phase 5; Phase 4 only routes `openai`. */
  apiFormat: 'openai' | 'anthropic';
  /** Derived: false when the entry rejects `tool_choice: required`. */
  supportsRequiredToolChoice: boolean;
}

// Total attempt timeout: UPSTREAM_TOTAL_TIMEOUT_MS -> UPSTREAM_TIMEOUT_MS -> 55 s (D13).

/** Streaming only: how long the upstream may take to send response headers (Pooling 1E). */
const DEFAULT_UPSTREAM_TTFB_TIMEOUT_MS = 15_000;

export function resolveUpstreamTtfbTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.UPSTREAM_TTFB_TIMEOUT_MS;
  if (!raw) return DEFAULT_UPSTREAM_TTFB_TIMEOUT_MS;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_UPSTREAM_TTFB_TIMEOUT_MS;
}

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

interface RoutePricing {
  inputCreditsPer1m: number;
  outputCreditsPer1m: number;
  cachedInputCreditsPer1m?: number | null;
}

interface RouterSnapshot {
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

interface RouteCandidate {
  providerId: string;
  providerName: string;
  baseUrl: string;
  /** Kept only inside the plan closure; never on the plan object. */
  credential: string;
  keyCount: number;
  providerModelId: string;
  priority: number;
  weight: number;
  ttfbTimeoutMs: number | null;
  upstreamPricing: RoutePricing | null;
  /**
   * Pool-request effective cost: both entry columns override, both null fall back to the model,
   * exactly one set is unknown (null) instead of silently using the model cost.
   */
  poolEffectivePricing: RoutePricing | null;
  // Serving model metadata (member model for a pool candidate; effective model otherwise).
  modelId: string;
  servedPublicModelId: string;
  modelContextLength: number;
  imageTokenAllowance: number | null;
  // Capability matrix used for per-request filtering and edge behaviour.
  supportsTools: boolean;
  supportsParallelTools: boolean;
  supportsReasoning: boolean;
  reasoningEchoRequired: boolean;
  supportsVision: boolean;
  usageInStream: boolean;
  maxOutputTokens: number | null;
  apiFormat: 'openai' | 'anthropic';
}

const DEFAULT_ROUTER_CACHE_TTL_MS = 30_000;
const STALE_RETRY_BACKOFF_MS = 5_000;

export function routerCacheTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.ROUTER_CACHE_TTL_MS;
  if (!raw) return DEFAULT_ROUTER_CACHE_TTL_MS;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_ROUTER_CACHE_TTL_MS;
}

function poolEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isPoolEnabled(env);
}

function lastResortEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CB_LAST_RESORT === 'true';
}

let routerSnapshot: RouterSnapshot | null = null;
let refreshInFlight: Promise<RouterSnapshot> | null = null;
/** After a failed refresh, serve the stale snapshot without retrying until this instant. */
let refreshNotBefore = 0;
/** providerId -> decrypted keys (empty when none). Cleared whenever the snapshot changes. */
const credentialCache = new Map<string, string[]>();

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

async function getSnapshot(): Promise<RouterSnapshot> {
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

function findModel(
  snapshot: RouterSnapshot,
  publicModelId: string,
): RouterModelSource | null {
  return (
    snapshot.byPublicModelId.get(publicModelId) ??
    snapshot.byNormalizedModelId.get(normalizeModelId(publicModelId)) ??
    null
  );
}

function credentialsFor(snapshot: RouterSnapshot, providerId: string): string[] {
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

// Keys that were just rate limited or refused, skipped until the stored instant. Process-local: each API
// instance learns on its own, at the cost of one failed attempt. The map holds a hash, never the key.
const keyCooldownUntil = new Map<string, number>();
const keyCooldownId = (providerId: string, key: string) =>
  `${providerId}:${createHash('sha256').update(key).digest('base64url').slice(0, 22)}`;

/**
 * Skip this route's key for `ms`, so the next requests go straight to the provider's other keys. Returns
 * whether the provider still has a key that is not cooling: when it has none, the error was the provider's
 * (capacity, an unavailable model), not one key's, and the caller should count it against the provider.
 */
export function coolDownKey(route: Pick<ResolvedRoute, 'providerId' | 'credential'>, ms: number): boolean {
  if (!route.credential || !(ms > 0)) return false;
  const now = Date.now();
  keyCooldownUntil.set(keyCooldownId(route.providerId, route.credential), now + ms);
  if (keyCooldownUntil.size > 10_000) {
    for (const [id, until] of keyCooldownUntil) if (until <= now) keyCooldownUntil.delete(id);
  }
  return (credentialCache.get(route.providerId) ?? []).some((key) => !isCooling(route.providerId, key, now));
}

/** Test seam: forget every cooled key. */
export function resetKeyCooldownsForTests(): void {
  keyCooldownUntil.clear();
}

function isCooling(providerId: string, key: string, now: number): boolean {
  const until = keyCooldownUntil.get(keyCooldownId(providerId, key));
  return until !== undefined && until > now;
}

/**
 * One candidate per usable key of a provider. The route's weight is split across those keys, so a provider
 * with three keys draws the same share of traffic as with one, spread over the keys; a key that fails hands
 * the request to the next candidate like any other failover. Cooling keys are left out while another key of
 * the provider is free; when every key is cooling they are all tried rather than dropping the provider.
 */
function pushPerKey(eligible: RouteCandidate[], keys: string[], candidate: Omit<RouteCandidate, 'credential' | 'keyCount'>): void {
  const now = Date.now();
  const free = keys.filter((key) => !isCooling(candidate.providerId, key, now));
  const use = free.length ? free : keys;
  for (const credential of use) {
    eligible.push({ ...candidate, credential, keyCount: keys.length, weight: candidate.weight / use.length });
  }
}

function modelUpstreamPricing(model: RouterModelSource): RoutePricing | null {
  const cost = resolvePoolEntryCost({
    input: model.providerCostInputPer1m,
    output: model.providerCostOutputPer1m,
    cachedInput: model.providerCostCachedInputPer1m,
  });
  return cost
    ? {
        inputCreditsPer1m: cost.input,
        outputCreditsPer1m: cost.output,
        cachedInputCreditsPer1m: cost.cachedInput,
      }
    : null;
}

interface CandidateBuild {
  /** Candidates that can serve every capability this request uses. */
  candidates: RouteCandidate[];
  /**
   * Required capabilities that no eligible candidate supports. Distinguishes
   * `unsupported_capability` (the model exists but cannot do tools/vision)
   * from `provider_not_configured` (no usable candidate at all).
   */
  unsupportedCapabilities: RequiredCapability[];
}

/** Sorts every text-only fallback behind every entry that reads images. */
const TEXT_ONLY_PRIORITY_OFFSET = 1_000_000;

/**
 * Candidate list for one model. Pool and legacy sources are mutually exclusive
 * (D2): when `POOL_ENABLED` and the model has at least one enabled pool entry,
 * only pool entries are considered — even if every one of them is filtered out.
 *
 * Phase 4 adds three filters on top of Pooling 1D:
 * - entries reserved for a non-OpenAI `api_format` are skipped (Phase 5);
 * - entries whose declared context is below the model's are skipped (D9);
 * - entries that cannot serve the request's tools are skipped; entries that cannot read its images are kept,
 *   behind the ones that can.
 */
function buildCandidates(
  snapshot: RouterSnapshot,
  model: RouterModelSource,
  usePool: boolean,
  required: readonly RequiredCapability[],
  options: { poolRequest?: boolean } = {},
): CandidateBuild {
  const enabledPool = (snapshot.poolByModelId.get(model.id) ?? []).filter((entry) => entry.isEnabled);
  const modelPricing = modelUpstreamPricing(model);
  const eligible: RouteCandidate[] = [];
  const poolVision = (supportsVision: boolean) =>
    supportsVision && (!options.poolRequest || model.imageTokenAllowance != null);

  if (usePool && enabledPool.length > 0) {
    for (const entry of enabledPool) {
      const provider = snapshot.providers.get(entry.providerId);
      if (!provider || provider.status !== 'active') continue;
      const keys = credentialsFor(snapshot, entry.providerId);
      if (!keys.length) continue;
      // Phase 4 only serves OpenAI translation. A future Phase 5 entry is not
      // routable yet; skipping is safer than sending it an OpenAI payload.
      if (entry.apiFormat !== 'openai') continue;
      // D9: an entry that declares less context than its model is a misconfigured
      // pool row. Never serve a request from it; other entries may still qualify.
      if (entry.contextLength != null && entry.contextLength < model.contextLength) continue;
      const entryOverrideComplete = entry.costInputPer1m != null && entry.costOutputPer1m != null;
      const entryOverridePricing = entryOverrideComplete
        ? {
            inputCreditsPer1m: entry.costInputPer1m!,
            outputCreditsPer1m: entry.costOutputPer1m!,
            cachedInputCreditsPer1m:
              entry.costCachedInputPer1m != null ? entry.costCachedInputPer1m : entry.costInputPer1m!,
          }
        : null;
      const poolCost = resolvePoolEntryCost(
        {
          input: model.providerCostInputPer1m,
          output: model.providerCostOutputPer1m,
          cachedInput: model.providerCostCachedInputPer1m,
        },
        {
          input: entry.costInputPer1m,
          output: entry.costOutputPer1m,
          cachedInput: entry.costCachedInputPer1m,
        },
      );
      const poolEffectivePricing = poolCost
        ? {
            inputCreditsPer1m: poolCost.input,
            outputCreditsPer1m: poolCost.output,
            cachedInputCreditsPer1m: poolCost.cachedInput,
          }
        : null;
      pushPerKey(eligible, keys, {
        providerId: provider.id,
        providerName: provider.name,
        baseUrl: provider.baseUrl,
        providerModelId: entry.providerModelId,
        priority: entry.priority,
        weight: entry.weight,
        ttfbTimeoutMs: entry.ttfbTimeoutMs ?? null,
        upstreamPricing: entryOverrideComplete ? entryOverridePricing : modelPricing,
        poolEffectivePricing,
        modelId: model.id,
        servedPublicModelId: model.publicModelId,
        modelContextLength: model.contextLength,
        imageTokenAllowance: model.imageTokenAllowance,
        supportsTools: entry.supportsTools,
        supportsParallelTools: entry.supportsParallelTools,
        supportsReasoning: entry.supportsReasoning,
        reasoningEchoRequired: entry.reasoningEchoRequired,
        supportsVision: poolVision(entry.supportsVision),
        usageInStream: entry.usageInStream,
        maxOutputTokens: entry.maxOutputTokens ?? null,
        apiFormat: entry.apiFormat,
      });
    }
  } else {
    // Legacy path: primary then fallback, never mixed with pool rows.
    const claims = legacyCapabilities(model.capabilities);
    const legacyMatrix = {
      supportsTools: claims.supportsTools,
      supportsParallelTools: true,
      supportsReasoning: claims.supportsReasoning,
      reasoningEchoRequired: false,
      supportsVision: poolVision(claims.supportsVision),
      usageInStream: true,
      maxOutputTokens: null,
      apiFormat: 'openai' as const,
    };
    const routeIdentity = {
      poolEffectivePricing: modelPricing,
      modelId: model.id,
      servedPublicModelId: model.publicModelId,
      modelContextLength: model.contextLength,
      imageTokenAllowance: model.imageTokenAllowance,
    };
    const primary = snapshot.providers.get(model.providerId);
    if (primary && primary.status === 'active') {
      const keys = credentialsFor(snapshot, primary.id);
      if (keys.length) {
        pushPerKey(eligible, keys, {
          providerId: primary.id,
          providerName: primary.name,
          baseUrl: primary.baseUrl,
          providerModelId: model.providerModelId,
          priority: 1,
          weight: 100,
          ttfbTimeoutMs: null,
          upstreamPricing: modelPricing,
          ...routeIdentity,
          ...legacyMatrix,
        });
      }
    }

    if (model.fallbackProviderId && model.fallbackProviderId !== model.providerId) {
      const fallback = snapshot.providers.get(model.fallbackProviderId);
      if (fallback && fallback.status === 'active') {
        const keys = credentialsFor(snapshot, fallback.id);
        if (keys.length) {
          pushPerKey(eligible, keys, {
            providerId: fallback.id,
            providerName: fallback.name,
            baseUrl: fallback.baseUrl,
            providerModelId: model.providerModelId,
            priority: 2,
            weight: 100,
            ttfbTimeoutMs: null,
            upstreamPricing: modelPricing,
            ...routeIdentity,
            ...legacyMatrix,
          });
        }
      }
    }
  }

  let needed = required;
  let candidates = eligible.filter((candidate) => supportsRequiredCapabilities(candidate, needed));
  // Entries that cannot read images still serve the request, without them: after every entry that can, or alone.
  if (needed.includes('vision')) {
    needed = needed.filter((one) => one !== 'vision');
    const textOnly = eligible
      .filter((candidate) => !candidates.includes(candidate) && supportsRequiredCapabilities(candidate, needed))
      .map((candidate) => ({ ...candidate, priority: candidate.priority + TEXT_ONLY_PRIORITY_OFFSET }));
    candidates = [...candidates, ...textOnly];
  }
  // Name only what no candidate can do. When each is covered by a different entry, none is missing on its own and
  // the whole set is what cannot be served.
  let unsupportedCapabilities: RequiredCapability[] = [];
  if (eligible.length > 0 && candidates.length === 0) {
    const missing = needed.filter((one) => !eligible.some((candidate) => supportsRequiredCapabilities(candidate, [one])));
    unsupportedCapabilities = missing.length ? missing : [...needed];
  }

  return { candidates, unsupportedCapabilities };
}

/** Weighted random permutation of one equal-priority group. */
function weightedShuffle<T extends { weight: number }>(candidates: T[], rng: () => number): T[] {
  const remaining = [...candidates];
  const ordered: T[] = [];

  while (remaining.length > 0) {
    if (remaining.length === 1) {
      ordered.push(remaining[0]!);
      break;
    }
    const total = remaining.reduce((sum, candidate) => sum + candidate.weight, 0);
    if (total <= 0) {
      ordered.push(...remaining);
      break;
    }
    const sample = rng();
    const roll = (Number.isFinite(sample) ? Math.min(Math.max(sample, 0), 0.999_999_999) : 0) * total;
    let pick = remaining.length - 1;
    let cumulative = 0;
    for (let i = 0; i < remaining.length; i += 1) {
      cumulative += remaining[i]!.weight;
      if (roll < cumulative) {
        pick = i;
        break;
      }
    }
    ordered.push(remaining[pick]!);
    remaining.splice(pick, 1);
  }

  return ordered;
}

/**
 * Ascending priority; inside one priority, weighted random without replacement.
 * Non-positive weights go after the positive-weight entries in stable order.
 */
function orderCandidates(candidates: RouteCandidate[], rng: () => number): RouteCandidate[] {
  const byPriority = new Map<number, RouteCandidate[]>();
  for (const candidate of candidates) {
    const group = byPriority.get(candidate.priority);
    if (group) group.push(candidate);
    else byPriority.set(candidate.priority, [candidate]);
  }

  const ordered: RouteCandidate[] = [];
  for (const priority of [...byPriority.keys()].sort((a, b) => a - b)) {
    const group = byPriority.get(priority)!;
    ordered.push(
      ...weightedShuffle(
        group.filter((candidate) => candidate.weight > 0),
        rng,
      ),
      ...group.filter((candidate) => candidate.weight <= 0),
    );
  }
  return ordered;
}

/**
 * Read-only circuit peek used by the deprecation redirect. Unlike `checkCircuit`
 * it never claims a half-open trial. An `open` state whose `openUntil` has
 * passed counts as not open.
 */
async function isCircuitBlocked(providerId: string, providerModelId: string): Promise<boolean> {
  const state = await getCircuitState(providerId, providerModelId);
  if (state.state !== 'open') return false;
  if (!state.openUntil) return true;
  const until = Date.parse(state.openUntil);
  return Number.isFinite(until) ? until > Date.now() : true;
}

/**
 * Public ids of the models a request can be routed to right now: not inactive, with at least one enabled
 * route whose provider is active and has a credential. Read from the snapshot, so no database round trip.
 */
export async function routableModelIds(): Promise<{ ids: Set<string>; snapshotAt: number }> {
  const snapshot = await getSnapshot();
  const usePool = poolEnabled();
  const ids = new Set<string>();
  for (const model of snapshot.byModelId.values()) {
    if (model.status !== 'inactive' && buildCandidates(snapshot, model, usePool, []).candidates.length > 0) {
      ids.add(model.publicModelId);
    }
  }
  for (const pool of snapshot.modelPools.values()) {
    if (pool.status !== 'active') continue;
    const build = buildPoolCandidateGroups(snapshot, pool, [], undefined, () => 0, false);
    if (build.groups.length > 0) ids.add(pool.slug);
  }
  return { ids, snapshotAt: snapshot.loadedAt };
}

export interface RoutablePoolEntry {
  slug: string;
  displayName: string;
  inputCreditsPer1m: number;
  outputCreditsPer1m: number;
  /** Smallest eligible member context, for model listings. */
  contextLength: number;
  capabilities: string[];
}

/** Active pools with at least one member candidate after no-loss rule 1, for /v1/models. */
export async function routablePools(): Promise<{ entries: RoutablePoolEntry[]; snapshotAt: number }> {
  const snapshot = await getSnapshot();
  const entries: RoutablePoolEntry[] = [];
  const pools = [...snapshot.modelPools.values()].sort(
    (a, b) => a.sortOrder - b.sortOrder || a.slug.localeCompare(b.slug),
  );
  for (const pool of pools) {
    if (pool.status !== 'active') continue;
    const build = buildPoolCandidateGroups(snapshot, pool, [], undefined, () => 0, false);
    if (build.groups.length === 0) continue;
    const contexts = build.groups.map((group) => group.model.contextLength);
    const capabilities = new Set<string>();
    for (const group of build.groups) {
      for (const capability of group.model.capabilities) capabilities.add(capability);
    }
    entries.push({
      slug: pool.slug,
      displayName: pool.displayName,
      inputCreditsPer1m: pool.inputCreditsPer1m,
      outputCreditsPer1m: pool.outputCreditsPer1m,
      contextLength: Math.min(...contexts),
      capabilities: [...capabilities],
    });
  }
  return { entries, snapshotAt: snapshot.loadedAt };
}

/** Resolve a model's sell pricing from the snapshot (used for the synthetic Anthropic alias listing). */
export async function findSnapshotModelPricing(
  publicModelId: string,
): Promise<{ inputCreditsPer1m: number; outputCreditsPer1m: number } | null> {
  const snapshot = await getSnapshot();
  const model = findModel(snapshot, publicModelId);
  if (!model) return null;
  return {
    inputCreditsPer1m: model.inputCreditsPer1m,
    outputCreditsPer1m: model.outputCreditsPer1m,
  };
}

/**
 * Pool id for an active pool-slug request (model public ids win over pool slugs), or null.
 * Used by HTTP handlers to build the caller-computed sticky key before startCompletion.
 */
export async function resolveActivePoolId(publicModelId: string): Promise<string | null> {
  try {
    const snapshot = await getSnapshot();
    if (findModel(snapshot, publicModelId)) return null;
    const pool = snapshot.modelPoolsByNormalizedSlug.get(normalizeModelId(publicModelId));
    return pool && pool.status === 'active' ? pool.id : null;
  } catch {
    return null;
  }
}

export interface RoutePlanOptions {
  /** Injectable RNG for deterministic tests; defaults to Math.random. */
  rng?: () => number;
  /**
   * Capabilities the inbound request actually uses. Candidates that cannot
   * serve every one of them are filtered out (Phase 4 / D9).
   */
  requiredCapabilities?: readonly RequiredCapability[];
  /** Estimated prompt tokens; pool candidates whose member context is smaller are dropped. */
  promptTokens?: number;
  /** Full caller-computed sticky key; only consulted for active pool-slug plans. */
  stickyKey?: string;
}

export interface RoutePlan {
  modelId: string | null;
  /** Pool id/slug for pool-slug requests; null for model-id requests. */
  poolId: string | null;
  poolSlug: string | null;
  contextLength: number;
  pricing: RoutePricing;
  deprecationWarning: string | null;
  /** Capability/context-filtered candidates before any circuit check. */
  candidateCount: number;
  /**
   * Required capabilities that no eligible candidate supports. Non-empty means
   * the request must be refused with `unsupported_capability` (400), not a
   * provider/configuration 503.
   */
  unsupportedCapabilities: RequiredCapability[];
  /** Pool's configured attempt limit; undefined keeps MAX_POOL_ATTEMPTS for model routes. */
  maxAttempts?: number;
  /** Pool sticky TTL (seconds) for post-serve sticky writes; absent on model routes. */
  poolStickyTtlSeconds?: number;
  /** Pool share window (minutes) for post-serve share-counter increments; absent on model routes. */
  poolShareWindowMinutes?: number;
  /** Pool request with zero candidates because every member failed only the context filter. */
  promptTooLong: boolean;
  /** Largest image allowance among eligible vision candidates (0 when none/model route). */
  maxImageTokenAllowance: number;
  /** Next candidate whose circuit admits this request, or null when exhausted. */
  next(): Promise<ResolvedRoute | null>;
  /** Earliest reopen time among circuits skipped so far, in ms. */
  retryAfterMs(): number | null;
}

function normalizeRequiredCapabilities(
  required: readonly RequiredCapability[] | undefined,
): RequiredCapability[] {
  if (!required?.length) return [];
  return [...new Set(required)];
}

export type CreateRoutePlanResult = { kind: 'not_found' } | { kind: 'ok'; plan: RoutePlan };

type PoolExclusionReason = 'cost_unknown' | 'cost_above_limit' | 'context';

interface PoolCandidateGroup {
  model: RouterModelSource;
  candidates: RouteCandidate[];
}

interface PoolCandidateBuild {
  /** Members with at least one candidate after cost and prompt-context filters, with ordered candidates. */
  groups: PoolCandidateGroup[];
  /** Largest eligible member context (used by the plan/listing contract). */
  contextLength: number;
  maxImageTokenAllowance: number;
  promptTooLong: boolean;
  /** Required capabilities no active member can serve (carried to the pool plan when no candidates remain). */
  unsupportedCapabilities: RequiredCapability[];
}

/** Build and filter one active member's candidates for a pool request. */
function buildPoolCandidateGroups(
  snapshot: RouterSnapshot,
  pool: RouterModelPoolSource,
  required: readonly RequiredCapability[],
  promptTokens: number | undefined,
  rng: () => number,
  logExclusions: boolean,
): PoolCandidateBuild {
  const usePool = poolEnabled();
  const activeMembers = [...snapshot.byModelId.values()].filter(
    (model) => model.poolId === pool.id && model.status === 'active',
  );
  const logged = new Set<string>();
  const logExclusion = (modelId: string, reason: PoolExclusionReason) => {
    if (!logExclusions) return;
    const key = `${modelId}:${reason}`;
    if (logged.has(key)) return;
    logged.add(key);
    console.info('[metrics] pool_member_excluded', { poolId: pool.id, modelId, reason });
  };

  const groups: PoolCandidateGroup[] = [];
  const unsupported = new Set<RequiredCapability>();
  let anyCapabilityCandidate = false;
  let contextLength = 0;
  let maxImageTokenAllowance = 0;
  let contextDropped = false;

  for (const member of activeMembers) {
    const build = buildCandidates(snapshot, member, usePool, required, { poolRequest: true });
    if (build.candidates.length > 0) anyCapabilityCandidate = true;
    for (const capability of build.unsupportedCapabilities) unsupported.add(capability);
    const keptAfterCost: RouteCandidate[] = [];
    for (const candidate of build.candidates) {
      const effective = candidate.poolEffectivePricing;
      if (!effective) {
        logExclusion(member.id, 'cost_unknown');
        continue;
      }
      if (
        exceedsPoolCostLimit(
          effective.inputCreditsPer1m,
          pool.inputCreditsPer1m,
          pool.floorEnabled,
          pool.marginFloorBps,
        ) ||
        exceedsPoolCostLimit(
          effective.outputCreditsPer1m,
          pool.outputCreditsPer1m,
          pool.floorEnabled,
          pool.marginFloorBps,
        ) ||
        exceedsPoolCostLimit(
          effective.cachedInputCreditsPer1m ?? effective.inputCreditsPer1m,
          pool.cachedInputCreditsPer1m ?? pool.inputCreditsPer1m,
          pool.floorEnabled,
          pool.marginFloorBps,
        )
      ) {
        logExclusion(member.id, 'cost_above_limit');
        continue;
      }
      keptAfterCost.push(candidate);
    }
    if (keptAfterCost.length === 0) continue;

    contextLength = Math.max(contextLength, member.contextLength);
    // Rule b: a member whose model context is below the estimated prompt cannot serve this prompt.
    if (promptTokens !== undefined && member.contextLength < promptTokens) {
      logExclusion(member.id, 'context');
      contextDropped = true;
      continue;
    }

    const ordered = orderCandidates(keptAfterCost, rng);
    groups.push({ model: member, candidates: ordered });
    for (const candidate of ordered) {
      if (candidate.supportsVision && member.imageTokenAllowance != null) {
        maxImageTokenAllowance = Math.max(maxImageTokenAllowance, member.imageTokenAllowance);
      }
    }
  }

  // At least one cost/capability-eligible member was dropped only for context and no candidate
  // remains (other members may have been dropped for cost without hiding this refusal).
  const promptTooLong = groups.length === 0 && contextDropped;
  const unsupportedCapabilities =
    groups.length === 0 && !anyCapabilityCandidate ? [...unsupported] : [];

  return { groups, contextLength, maxImageTokenAllowance, promptTooLong, unsupportedCapabilities };
}

/**
 * Two-level pool model order: primary (pool_weight > 0) then overflow (weight <= 0).
 * On a vision request, each level is split into vision-capable and text-only model groups so
 * callers can round-robin all vision-capable models before any text-only model.
 */
function orderPoolGroups(
  groups: PoolCandidateGroup[],
  rng: () => number,
  visionRequest: boolean,
  state: {
    overCapModelIds: ReadonlySet<string>;
    stickyModelId: string | null;
  } = { overCapModelIds: new Set<string>(), stickyModelId: null },
): {
  primary: { vision: PoolCandidateGroup[]; textOnly: PoolCandidateGroup[] };
  overflow: { vision: PoolCandidateGroup[]; textOnly: PoolCandidateGroup[] };
} {
  const { overCapModelIds, stickyModelId } = state;
  const shuffleGroups = (subset: PoolCandidateGroup[]) => {
    const sticky =
      stickyModelId && !overCapModelIds.has(stickyModelId)
        ? subset.find((group) => group.model.id === stickyModelId)
        : undefined;
    const remaining = sticky ? subset.filter((group) => group !== sticky) : subset;
    return [
      ...(sticky ? [sticky] : []),
      ...weightedShuffle(
        remaining.map((group) => ({ weight: group.model.poolWeight, group })),
        rng,
      ).map((entry) => entry.group),
    ];
  };
  const orderLevel = (subset: PoolCandidateGroup[]) => {
    if (!visionRequest) return { vision: [] as PoolCandidateGroup[], textOnly: shuffleGroups(subset) };
    const vision = subset.filter((group) => group.candidates.some((candidate) => candidate.supportsVision));
    const visionSet = new Set(vision);
    const textOnly = subset.filter((group) => !visionSet.has(group));
    return { vision: shuffleGroups(vision), textOnly: shuffleGroups(textOnly) };
  };
  // Over-cap members move to overflow (after all primary members); the cap only changes order.
  return {
    primary: orderLevel(
      groups.filter((group) => group.model.poolWeight > 0 && !overCapModelIds.has(group.model.id)),
    ),
    overflow: orderLevel(
      groups.filter((group) => group.model.poolWeight <= 0 || overCapModelIds.has(group.model.id)),
    ),
  };
}

/** Round-robin across models in model order, so attempt 2 is a different model whenever one exists. */
function roundRobinCandidates(groups: PoolCandidateGroup[]): RouteCandidate[] {
  const ordered: RouteCandidate[] = [];
  const maxLength = Math.max(0, ...groups.map((group) => group.candidates.length));
  for (let index = 0; index < maxLength; index += 1) {
    for (const group of groups) {
      const candidate = group.candidates[index];
      if (candidate) ordered.push(candidate);
    }
  }
  return ordered;
}

function assemblePlan(params: {
  modelId: string | null;
  poolId: string | null;
  poolSlug: string | null;
  contextLength: number;
  pricing: RoutePricing;
  deprecationWarning: string | null;
  ordered: RouteCandidate[];
  unsupportedCapabilities: RequiredCapability[];
  maxAttempts?: number;
  poolStickyTtlSeconds?: number;
  poolShareWindowMinutes?: number;
  promptTooLong: boolean;
  maxImageTokenAllowance: number;
}): RoutePlan {
  let cursor = 0;
  let returned = 0;
  let nextCalls = 0;
  let lastResortUsed = false;
  let earliestRetryMs: number | null = null;

  const toRoute = (candidate: RouteCandidate, attemptIndex: number, isTrial: boolean): ResolvedRoute => ({
    providerName: candidate.providerName,
    baseUrl: candidate.baseUrl,
    credential: candidate.credential,
    providerModelId: candidate.providerModelId,
    modelId: candidate.modelId,
    servedPublicModelId: candidate.servedPublicModelId,
    poolId: params.poolId,
    contextLength: candidate.modelContextLength,
    pricing: params.pricing,
    upstreamPricing: params.poolId ? candidate.poolEffectivePricing : candidate.upstreamPricing,
    providerId: candidate.providerId,
    isUsingFallback: attemptIndex > 0,
    deprecationWarning: params.deprecationWarning,
    attemptIndex,
    isTrial,
    keyCount: candidate.keyCount,
    ttfbTimeoutMs: candidate.ttfbTimeoutMs,
    supportsTools: candidate.supportsTools,
    supportsParallelTools: candidate.supportsParallelTools,
    supportsReasoning: candidate.supportsReasoning,
    reasoningEchoRequired: candidate.reasoningEchoRequired,
    supportsVision: candidate.supportsVision,
    usageInStream: candidate.usageInStream,
    maxOutputTokens: candidate.maxOutputTokens,
    apiFormat: candidate.apiFormat,
    supportsRequiredToolChoice: supportsRequiredToolChoice(candidate),
  });

  return {
    modelId: params.modelId,
    poolId: params.poolId,
    poolSlug: params.poolSlug,
    contextLength: params.contextLength,
    pricing: params.pricing,
    deprecationWarning: params.deprecationWarning,
    candidateCount: params.ordered.length,
    unsupportedCapabilities: params.unsupportedCapabilities,
    maxAttempts: params.maxAttempts,
    poolStickyTtlSeconds: params.poolStickyTtlSeconds,
    poolShareWindowMinutes: params.poolShareWindowMinutes,
    promptTooLong: params.promptTooLong,
    maxImageTokenAllowance: params.maxImageTokenAllowance,
    async next(): Promise<ResolvedRoute | null> {
      const isFirstCall = nextCalls === 0;
      nextCalls += 1;
      const blocked: { candidate: RouteCandidate; retryAfterMs: number | null }[] = [];

      while (cursor < params.ordered.length) {
        const candidate = params.ordered[cursor++]!;
        const check = await checkCircuit(candidate.providerId, candidate.providerModelId);
        if (check.open) {
          if (check.retryAfterMs != null && check.retryAfterMs > 0) {
            earliestRetryMs =
              earliestRetryMs == null
                ? check.retryAfterMs
                : Math.min(earliestRetryMs, check.retryAfterMs);
          }
          blocked.push({ candidate, retryAfterMs: check.retryAfterMs });
          continue;
        }
        return toRoute(candidate, returned++, check.isTrial);
      }

      // CB_LAST_RESORT may probe any ordered candidate whose circuit reopens soonest, once,
      // and only if the very first next() was blocked solely by open circuits. Candidates
      // blocked because another request holds the trial have no reopen time and are never
      // probed (D7: exactly one half-open trial).
      const reopenable = blocked.filter((entry) => entry.retryAfterMs != null);
      if (isFirstCall && !lastResortUsed && lastResortEnabled() && reopenable.length > 0) {
        lastResortUsed = true;
        let pick = reopenable[0]!;
        for (const entry of reopenable) {
          if (entry.retryAfterMs! < pick.retryAfterMs!) pick = entry;
        }
        return toRoute(pick.candidate, returned++, false);
      }

      return null;
    },
    retryAfterMs(): number | null {
      return earliestRetryMs;
    },
  };
}

/**
 * Build a per-request route plan from the in-memory snapshot (Pooling Phase 1D/2).
 * A model id always wins; otherwise an active pool slug builds a member pool plan.
 */
export async function createRoutePlan(
  publicModelId: string,
  opts: RoutePlanOptions = {},
): Promise<CreateRoutePlanResult> {
  const snapshot = await getSnapshot();
  const requested = findModel(snapshot, publicModelId);
  const usePool = poolEnabled();
  const required = normalizeRequiredCapabilities(opts.requiredCapabilities);
  const rng = opts.rng ?? Math.random;

  if (!requested) {
    const pool = snapshot.modelPoolsByNormalizedSlug.get(normalizeModelId(publicModelId));
    if (!pool || pool.status !== 'active') return { kind: 'not_found' };
    const build = buildPoolCandidateGroups(snapshot, pool, required, opts.promptTokens, rng, true);
    const activeMembers = [...snapshot.byModelId.values()].filter(
      (member) => member.poolId === pool.id && member.status === 'active',
    );
    const needsShareState = activeMembers.some((member) => member.poolMaxShareBps != null);
    const [shareCounts, stickyModelId] = await Promise.all([
      needsShareState
        ? readPoolShareCounts({
            poolId: pool.id,
            modelIds: activeMembers.map((member) => member.id),
            shareWindowMinutes: pool.shareWindowMinutes,
          })
        : Promise.resolve(null),
      opts.stickyKey && pool.stickyTtlSeconds > 0
        ? readStickyModel(opts.stickyKey)
        : Promise.resolve(null),
    ]);
    const overCapModelIds = new Set<string>();
    if (shareCounts) {
      for (const member of activeMembers) {
        if (member.poolMaxShareBps == null) continue;
        if (
          isPoolMemberOverShareCap({
            memberCount: shareCounts.byModel[member.id] ?? 0,
            poolTotal: shareCounts.total,
            maxShareBps: member.poolMaxShareBps,
            minSample: pool.shareMinSample,
          })
        ) {
          overCapModelIds.add(member.id);
        }
      }
    }
    const orderedGroups = orderPoolGroups(build.groups, rng, required.includes('vision'), {
      overCapModelIds,
      stickyModelId,
    });
    // Round-robin each level separately; within a level all vision-capable models' candidates run
    // before any text-only model candidate. Overflow candidates are strictly after primary candidates.
    // Note: CB_LAST_RESORT may still probe any ordered candidate whose circuit reopens soonest.
    const ordered = [
      ...roundRobinCandidates(orderedGroups.primary.vision),
      ...roundRobinCandidates(orderedGroups.primary.textOnly),
      ...roundRobinCandidates(orderedGroups.overflow.vision),
      ...roundRobinCandidates(orderedGroups.overflow.textOnly),
    ];
    return {
      kind: 'ok',
      plan: assemblePlan({
        modelId: null,
        poolId: pool.id,
        poolSlug: pool.slug,
        contextLength: build.contextLength,
        pricing: {
          inputCreditsPer1m: pool.inputCreditsPer1m,
          outputCreditsPer1m: pool.outputCreditsPer1m,
          cachedInputCreditsPer1m: pool.cachedInputCreditsPer1m,
        },
        deprecationWarning: null,
        ordered,
        unsupportedCapabilities: build.unsupportedCapabilities,
        maxAttempts: pool.maxAttempts,
        poolStickyTtlSeconds: pool.stickyTtlSeconds,
        poolShareWindowMinutes: pool.shareWindowMinutes,
        promptTooLong: build.promptTooLong,
        maxImageTokenAllowance: build.maxImageTokenAllowance,
      }),
    };
  }
  if (requested.status === 'inactive') return { kind: 'not_found' };

  let effective = requested;
  let build = buildCandidates(snapshot, requested, usePool, required);
  let deprecationWarning =
    requested.status === 'deprecated' ? `model '${publicModelId}' is deprecated` : null;

  // Deprecation redirect: only when the replacement is usable for THIS request
  // (same required capabilities) AND at least one of its candidates has a
  // circuit that is not open. The peek never claims a trial.
  if (requested.status === 'deprecated' && requested.replacementModelAlias) {
    const replacement = findModel(snapshot, requested.replacementModelAlias);
    if (replacement && replacement.status === 'active') {
      const replacementBuild = buildCandidates(snapshot, replacement, usePool, required);
      if (replacementBuild.candidates.length > 0) {
        const blocked = await Promise.all(
          replacementBuild.candidates.map((candidate) =>
            isCircuitBlocked(candidate.providerId, candidate.providerModelId),
          ),
        );
        if (blocked.some((isBlocked) => !isBlocked)) {
          effective = replacement;
          build = replacementBuild;
          deprecationWarning = `model '${publicModelId}' is deprecated; redirected to '${requested.replacementModelAlias}'`;
        }
      }
    }
  }

  const ordered = orderCandidates(build.candidates, rng);
  const pricing: RoutePricing = {
    inputCreditsPer1m: effective.inputCreditsPer1m,
    outputCreditsPer1m: effective.outputCreditsPer1m,
    cachedInputCreditsPer1m: effective.cachedInputCreditsPer1m,
  };

  return {
    kind: 'ok',
    plan: assemblePlan({
      modelId: effective.id,
      poolId: null,
      poolSlug: null,
      contextLength: effective.contextLength,
      pricing,
      deprecationWarning,
      ordered,
      unsupportedCapabilities: build.unsupportedCapabilities,
      promptTooLong: false,
      maxImageTokenAllowance: 0,
    }),
  };
}

export interface UpstreamRequest {
  route: ResolvedRoute;
  body: Record<string, unknown>;
  stream: boolean;
  signal?: AbortSignal;
  /** Optional per-attempt total timeout; defaults to UPSTREAM_TOTAL_TIMEOUT_MS (D13). */
  totalTimeoutMs?: number;
  /** Streaming only: time allowed before response headers. Defaults to the route/env value. */
  ttfbTimeoutMs?: number;
}

export class OpenAiCompatibleAdapter {
  async dispatchRequest(req: UpstreamRequest): Promise<Response> {
    const { route, body, stream } = req;
    const url = `${route.baseUrl.replace(/\/$/, '')}/chat/completions`;
    const payload: Record<string, unknown> = { ...body, model: route.providerModelId, stream };
    stripMultiplierParams(payload);
    // Pool entry says the upstream rejects this field (Cohere 422s on it): drop it rather than fail the call.
    if (!route.supportsParallelTools) delete payload.parallel_tool_calls;
    clampOutputCap(payload, route.maxOutputTokens);
    // Ask for the final usage chunk so streamed requests bill real token counts, not estimates.
    if (stream) {
      const opts = typeof body.stream_options === 'object' && body.stream_options !== null ? body.stream_options : {};
      payload.stream_options = { ...opts, include_usage: true };
    }

    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (route.credential) headers['authorization'] = `Bearer ${route.credential}`;

    // Client disconnect aborts the upstream call too, so we stop paying for tokens nobody reads.
    const timeoutMs =
      req.totalTimeoutMs && req.totalTimeoutMs > 0 ? req.totalTimeoutMs : resolveUpstreamTotalTimeoutMs();
    // A stream is held to the total budget only until headers arrive; after that a live stream may run as
    // long as it keeps sending, and only a silent upstream is cut (see withIdleAbort). A fixed total cap
    // cut long answers mid-way, and the client then paid the whole prompt again on its retry.
    const totalController = new AbortController();
    const totalTimer = setTimeout(
      () => totalController.abort(new DOMException('upstream total timeout', 'TimeoutError')),
      timeoutMs,
    );
    totalTimer.unref?.();

    // TTFB applies only to streams: a non-stream request legitimately takes the whole
    // generation time before headers arrive. The per-route override wins over the env default.
    let ttfbController: AbortController | null = null;
    let ttfbTimer: ReturnType<typeof setTimeout> | null = null;
    if (stream) {
      const ttfbMs =
        req.ttfbTimeoutMs ??
        (route.ttfbTimeoutMs != null && route.ttfbTimeoutMs > 0 ? route.ttfbTimeoutMs : undefined) ??
        resolveUpstreamTtfbTimeoutMs();
      ttfbController = new AbortController();
      ttfbTimer = setTimeout(() => {
        ttfbController!.abort(Object.assign(new Error('ttfb timeout'), { name: 'TtfbTimeoutError' }));
      }, ttfbMs);
    }

    const signals = [totalController.signal];
    if (req.signal) signals.unshift(req.signal);
    if (ttfbController) signals.push(ttfbController.signal);
    const signal = signals.length === 1 ? signals[0]! : AbortSignal.any(signals);

    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal,
      });
    } catch (error) {
      clearTimeout(totalTimer);
      throw error;
    } finally {
      // Headers received (or the request failed): TTFB no longer applies.
      if (ttfbTimer) clearTimeout(ttfbTimer);
    }
    if (!stream) return res; // the total budget still covers reading the body
    clearTimeout(totalTimer);
    return withIdleAbort(res, totalController, resolveUpstreamStreamIdleTimeoutMs());
  }
}

const DEFAULT_UPSTREAM_STREAM_IDLE_TIMEOUT_MS = 60_000;

/** The provider stopped sending on an open stream for longer than the idle budget. */
export class UpstreamIdleTimeoutError extends Error {
  constructor(readonly idleMs: number) {
    super('upstream stream idle timeout');
    this.name = 'TimeoutError';
  }
}

/** Longest silence allowed between two chunks of a streamed upstream body: UPSTREAM_STREAM_IDLE_TIMEOUT_MS, else 60 s. */
export function resolveUpstreamStreamIdleTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.UPSTREAM_STREAM_IDLE_TIMEOUT_MS);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_UPSTREAM_STREAM_IDLE_TIMEOUT_MS;
}

/**
 * Pass the body through, aborting the upstream call when it sends nothing for `idleMs`. The clock runs only
 * while waiting on the upstream, so a slow client (backpressure) never counts as an idle upstream.
 */
function withIdleAbort(res: Response, controller: AbortController, idleMs: number): Response {
  if (!res.body) return res;
  const reader = res.body.getReader();
  let idleError: UpstreamIdleTimeoutError | null = null;
  const body = new ReadableStream<Uint8Array>({
    async pull(out) {
      const timer = setTimeout(() => {
        // Fail the consumer here: aborting the fetch alone can surface as a clean end or a bare abort.
        idleError = new UpstreamIdleTimeoutError(idleMs);
        out.error(idleError);
        controller.abort(idleError);
        void reader.cancel(idleError).catch(() => {});
      }, idleMs);
      timer.unref?.();
      try {
        const { done, value } = await reader.read();
        if (idleError) return;
        if (done) out.close();
        else out.enqueue(value);
      } catch (error) {
        out.error(idleError ?? error);
      } finally {
        clearTimeout(timer);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
}

const upstreamAdapter = new OpenAiCompatibleAdapter();

export async function callProvider(req: UpstreamRequest): Promise<Response> {
  return upstreamAdapter.dispatchRequest(req);
}

/** Failure classes produced by the attempt loop (Appendix B). */
export type UpstreamFailureKind =
  | 'timeout'
  | 'ttfb_timeout'
  | 'network'
  | 'invalid_body'
  | 'client_abort';

export type UpstreamErrorInput = number | UpstreamFailureKind;

export interface NormalizedError {
  type: string;
  code: string;
  httpStatus: number;
  countAsFailure: boolean;
  /** True when another candidate may be attempted. */
  failover: boolean;
  /** True when the provider should raise an operator alert (rate-limited by 1F). */
  alert: boolean;
}

/**
 * Appendix B, single source of truth. The final client envelope is built from
 * `httpStatus`/`type`/`code`; upstream text and status are never included.
 */
// Providers that report an empty account balance as a plain 400/422 instead of 402.
const OUT_OF_CREDIT = /insufficient[ _-]?(balance|credit|fund|quota)|quota[ _-]?exceeded|out of credits?|balance[ _-]?(exhausted|too low|is not enough)|payment[ _-]?required|billing/i;

// A provider that cannot read the request's image refuses the request, not the service. A 404 is only that when it
// says so in routing terms, so a wrong model id still counts against the provider.
const NO_IMAGE_ENDPOINT = /no endpoints found that support image\b/i;
const IMAGE_REFUSED =
  /does not support (image|vision)|image[ _-]?(input|url)s? (is|are) not supported|not a (multimodal|vision) model|image_url is only supported by certain models|at most 0 image/i;

function refusesImageInput(status: number, body: string): boolean {
  if (status === 404) return NO_IMAGE_ENDPOINT.test(body);
  return [400, 415, 422].includes(status) && (NO_IMAGE_ENDPOINT.test(body) || IMAGE_REFUSED.test(body));
}

/**
 * `body` (the upstream error text) is read for two cases only: a refused image input, and an out-of-credit
 * message, which is treated as 402 so the next pool entry serves the same request.
 */
export function normalizeUpstreamError(upstreamStatus: UpstreamErrorInput, body?: string): NormalizedError {
  if (typeof upstreamStatus === 'number' && upstreamStatus >= 400 && upstreamStatus < 500 && body && OUT_OF_CREDIT.test(body)) {
    upstreamStatus = 402;
  }
  if (typeof upstreamStatus === 'number' && body && refusesImageInput(upstreamStatus, body.slice(0, 1000))) {
    return {
      type: 'invalid_request_error',
      code: 'unsupported_capability',
      httpStatus: 400,
      countAsFailure: false,
      failover: true,
      alert: false,
    };
  }
  if (upstreamStatus === 'client_abort') {
    // No meaningful response: the client is gone. Never counts against the provider.
    return {
      type: 'server_error',
      code: 'provider_error',
      httpStatus: 503,
      countAsFailure: false,
      failover: false,
      alert: false,
    };
  }
  if (upstreamStatus === 'timeout') {
    return {
      type: 'server_error',
      code: 'provider_timeout',
      httpStatus: 503,
      countAsFailure: false,
      failover: false,
      alert: false,
    };
  }
  if (upstreamStatus === 'ttfb_timeout') {
    return {
      type: 'server_error',
      code: 'provider_timeout',
      httpStatus: 503,
      countAsFailure: true,
      failover: true,
      alert: false,
    };
  }
  if (upstreamStatus === 'network' || upstreamStatus === 'invalid_body') {
    return {
      type: 'server_error',
      code: 'provider_error',
      httpStatus: 503,
      countAsFailure: true,
      failover: true,
      alert: false,
    };
  }

  const status = upstreamStatus;
  if (status === 401 || status === 403 || status === 402) {
    return {
      type: 'server_error',
      code: 'provider_auth_failed',
      httpStatus: 503,
      countAsFailure: true,
      failover: true,
      alert: true,
    };
  }
  if (status === 404) {
    return {
      type: 'server_error',
      code: 'provider_error',
      httpStatus: 503,
      countAsFailure: true,
      failover: true,
      alert: true,
    };
  }
  if (status === 408) {
    return {
      type: 'server_error',
      code: 'provider_timeout',
      httpStatus: 503,
      countAsFailure: true,
      failover: true,
      alert: false,
    };
  }
  if (status === 429) {
    return {
      type: 'rate_limit_error',
      code: 'provider_rate_limited',
      httpStatus: 429,
      countAsFailure: true,
      failover: true,
      alert: false,
    };
  }
  if (status >= 500) {
    return {
      type: 'server_error',
      code: 'provider_error',
      httpStatus: 503,
      countAsFailure: true,
      failover: true,
      alert: false,
    };
  }
  // 400 / 422 and every other 4xx: the request is likely at fault, do not retry.
  return {
    type: 'server_error',
    code: 'provider_error',
    httpStatus: 503,
    countAsFailure: false,
    failover: false,
    alert: false,
  };
}
