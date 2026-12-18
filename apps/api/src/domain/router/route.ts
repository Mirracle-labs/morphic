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
