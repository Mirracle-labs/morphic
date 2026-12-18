import { normalizeModelId } from '@morphic/shared/models';
import { exceedsPoolCostLimit } from '@morphic/shared/pool-cost';
import { checkCircuit } from '../circuit-breaker';
import { supportsRequiredToolChoice, type RequiredCapability } from '../provider-capabilities';
import {
  isPoolMemberOverShareCap,
  readPoolShareCounts,
  readStickyModel,
} from '../pool-state';
import {
  buildCandidates,
  isCircuitBlocked,
  orderCandidates,
  weightedShuffle,
  type RouteCandidate,
  type RoutePricing,
} from './candidates';
import type { ResolvedRoute } from './route';
import {
  findModel,
  getSnapshot,
  lastResortEnabled,
  poolEnabled,
  type RouterModelPoolSource,
  type RouterModelSource,
  type RouterSnapshot,
} from './snapshot';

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

