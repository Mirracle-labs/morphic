import { resolvePoolEntryCost } from '@morphic/shared/pool-cost';
import { getCircuitState } from '../circuit-breaker';
import {
  legacyCapabilities,
  supportsRequiredCapabilities,
  type RequiredCapability,
} from '../provider-capabilities';
import { isCooling } from './key-cooldown';
import { credentialsFor, type RouterModelSource, type RouterSnapshot } from './snapshot';

export interface RoutePricing {
  inputCreditsPer1m: number;
  outputCreditsPer1m: number;
  cachedInputCreditsPer1m?: number | null;
}

export interface RouteCandidate {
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
export function buildCandidates(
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
export function weightedShuffle<T extends { weight: number }>(candidates: T[], rng: () => number): T[] {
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
export function orderCandidates(candidates: RouteCandidate[], rng: () => number): RouteCandidate[] {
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
export async function isCircuitBlocked(providerId: string, providerModelId: string): Promise<boolean> {
  const state = await getCircuitState(providerId, providerModelId);
  if (state.state !== 'open') return false;
  if (!state.openUntil) return true;
  const until = Date.parse(state.openUntil);
  return Number.isFinite(until) ? until > Date.now() : true;
}
