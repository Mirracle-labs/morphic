import { reserve, settle, InsufficientCreditsError, hardReserveCap, type Reservation } from '@morphic/db/billing';
import { IMAGE_NOTICE } from './client-messages';
import { countImages, lastMessageHasImage, stripImages } from './images';
import {
  computeSettledCharge,
  estimatePromptTokens,
  estimatePromptTokensForReservation,
  reserveOutputCap,
} from '@morphic/shared/credits';
import {
  createRoutePlan,
  callProvider,
  coolDownKey,
  normalizeUpstreamError,
  type ResolvedRoute,
  type NormalizedError,
  type RoutePlan,
  type UpstreamErrorInput,
  type UpstreamFailureKind,
} from './router';
import { recordFailure, recordSuccess, releaseTrial, getCircuitState } from './circuit-breaker';
import type { RequiredCapability } from './provider-capabilities';
import { logRequest } from '../middleware/logger';
import { notifyLowBalance } from '../lib/notify';
import { alertNegativeMargin } from '../lib/alert';
import { sanitizeCompletionBody } from '../lib/sse-sanitize';
import { requestedOutputCap, setOutputCap } from './request-guards';
import { readCachedTokensFromUsage } from './openai-usage';
import { recordPoolShareServe, writeStickyModel } from './pool-state';

/**
 * Shared completion orchestration: route plan -> reserve once -> dispatch/failover
 * -> settle/log. Both the OpenAI and Anthropic edges use this so there is exactly
 * one billing implementation.
 */

export interface CompletionAuth {
  requestId: string;
  userId: string;
  apiKeyId: string;
  /** Client app from attribution headers, for public Apps analytics. */
  app?: string | null;
}

export interface StartCompletionInput {
  auth: CompletionAuth;
  publicModelId: string;
  /** OpenAI-shaped body. Exactly one of `body` / `prepareBody` is required. */
  body?: Record<string, unknown>;
  /**
   * Build the OpenAI-shaped body after the route is resolved. Used by the
   * Anthropic edge to clamp `max_tokens` against the model's context length.
   */
  prepareBody?: (route: ResolvedRoute, reservedOutputCap?: number) => Record<string, unknown>;
  /**
   * Estimated prompt tokens for the route plan's context filter. Anthropic computes it from
   * the translated request because it has no body before the plan; OpenAI computes it from body.
   */
  promptTokens?: number;
  /** Raw client output cap before any route clamp (Anthropic passes request.max_tokens). */
  requestedMaxTokens?: number | null;
  wantsStream: boolean;
  signal?: AbortSignal;
  /** Per-attempt total timeout (Anthropic uses 180 s). */
  totalTimeoutMs?: number;
  /** Streaming only: time allowed before response headers. */
  ttfbTimeoutMs?: number;
  /**
   * Capabilities the inbound request uses (tools/vision). The route plan filters
   * pool entries and legacy candidates by them; an unsatisfiable request is
   * refused before any reservation (Phase 4 / D9).
   */
  requiredCapabilities?: readonly RequiredCapability[];
  /** Full caller-computed sticky key; passed to createRoutePlan for pool requests. */
  stickyKey?: string;
  /** Called once the route plan is built (e.g. to set the deprecation header). */
  onPlan?: (plan: RoutePlan) => void;
  /**
   * Extra non-stream body validation on top of the OpenAI sanitizer. Throwing
   * turns the attempt into `invalid_body`, which may fail over (Anthropic uses
   * this so an unusable completion never gets billed).
   */
  validateNonStreamBody?: (json: Record<string, unknown>) => void;
  /**
   * Seam for Pooling 1F's rate-limited provider alert. The loop calls it
   * fire-and-forget when `normalizeUpstreamError(...).alert` is true.
   */
  onProviderAlert?: (event: ProviderAlertEvent) => void | Promise<void>;
}

export interface ProviderAlertEvent {
  requestId: string;
  providerId: string;
  providerName: string;
  /** Upstream HTTP status, or the failure kind for transport errors. */
  upstreamStatus: UpstreamErrorInput;
  code: string;
}

export interface FinalizeInput {
  promptTokens: number;
  completionTokens: number;
  /** Provider-reported cached input tokens (clamped on settlement). */
  cachedTokens?: number;
  latencyMs: number;
  status?: 'success' | 'error' | 'partial';
  errorType?: string | null;
  error?: string | null;
  streamed: boolean;
  /** Record upstream cost on an error row only when provider tokens were actually produced. */
  recordUpstreamCost?: boolean;
}

export interface FinalizedCompletion {
  actualCredits: number;
  upstreamCostCredits: number | null;
}

export interface CompletionAttempt {
  providerId: string;
  providerModelId: string;
  /** `success`, `http_<status>`, or the transport failure kind. */
  outcome: string;
  latencyMs: number;
}

export interface CompletionRefusal {
  kind: 'refusal';
  reason:
    | 'model_not_found'
    | 'routing_unavailable'
    | 'provider_not_configured'
    | 'provider_unavailable'
    | 'unsupported_capability'
    | 'prompt_too_long'
    | 'insufficient_credits'
    | 'in_flight_budget_exhausted';
  route: ResolvedRoute | null;
  message: string;
  /** Only for `provider_unavailable`; the route plan's earliest circuit reopen. */
  retryAfterMs?: number | null;
  /** Present for an in-flight budget refusal. */
  retryAfterSeconds?: number;
  /** Only for `unsupported_capability`; what the model cannot do. */
  capabilities?: RequiredCapability[];
}

export interface CompletionFailure {
  kind: 'failure';
  route: ResolvedRoute;
  norm: NormalizedError;
  failureKind: 'unreachable' | 'upstream';
  upstreamStatus: UpstreamErrorInput;
  /** Present on 429 provider rate-limit failures so callers can emit Retry-After (FIX-P1-04). */
  retryAfterSeconds?: number;
}

export interface CompletionSuccess {
  kind: 'success';
  route: ResolvedRoute;
  upstream: Response;
  promptTokens: number;
  gatewayLatencyMs: number;
  body: Record<string, unknown>;
  /** Non-stream only: sanitized body (model rewritten, no provider identity). */
  sanitized: { json: Record<string, unknown>; body: string } | null;
  /** Every attempt, in order, for Pooling 1F observability. */
  attempts: CompletionAttempt[];
  /** A sentence to put in front of the answer: the user just sent an image this model did not get. */
  notice: string | null;
  /** Resolves to a billing refusal only when speculative reservation was denied. */
  reserveRefusal(): Promise<CompletionRefusal | null>;
  /**
   * Charge a response will report (and settlement will store) for these counts. Awaits the
   * reservation for speculative streams; null/refused reservations charge 0. Uses the exact
   * pricing and shared pure function finalize/settle use.
   */
  estimateCharge(input: {
    promptTokens: number;
    completionTokens: number;
    cachedTokens?: number;
    status?: 'success' | 'error' | 'partial';
  }): Promise<number>;
  finalize(input: FinalizeInput): Promise<FinalizedCompletion>;
}

export type CompletionResult = CompletionRefusal | CompletionFailure | CompletionSuccess;

export function formatBillingRefusalMessage(
  error: Pick<
    InsufficientCreditsError,
    'reason' | 'required' | 'available' | 'canLowerOutputLimit' | 'onlyUnlimitedPassHeld'
  >,
): string {
  const isHeld = error.reason === 'held';
  const hideFreeBalance = isHeld && error.available >= error.required;
  const message = !isHeld
    ? `Not enough credits: this request needs ${error.required} credits and ${error.available} are available.`
    : error.onlyUnlimitedPassHeld
      ? "Your other requests are using this pass's remaining allowance. Retry when they finish."
      : hideFreeBalance
        ? `Your other requests are holding credits: this one needs ${error.required}. Retry when they finish.`
        : `Your other requests are holding credits: this one needs ${error.required} and ${error.available} are free. Retry when they finish.`;

  return `${message}${error.canLowerOutputLimit && !hideFreeBalance ? ' You can also lower the output token limit.' : ''}`;
}

function billingRefusal(error: InsufficientCreditsError, route: ResolvedRoute): CompletionRefusal {
  const reason = error.reason === 'held' ? 'in_flight_budget_exhausted' : 'insufficient_credits';

  return {
    kind: 'refusal',
    reason,
    route,
    message: formatBillingRefusalMessage(error),
    ...(error.reason === 'held' ? { retryAfterSeconds: 5 } : {}),
  };
}

const DEFAULT_MAX_POOL_ATTEMPTS = 3;

/** Settlements still writing after their response went out; a restart waits for them (see index.ts). */
const pendingSettlements = new Set<Promise<unknown>>();

/**
 * Settle without holding the response: the client already has every byte, and settling is several
 * round trips to a distant database. Failures are logged; the reservation sweep refunds what never settled.
 */
export function finalizeLater(settlement: Promise<unknown>): void {
  const tracked = settlement
    .catch((error: unknown) => console.error('[billing] settle failed', { name: (error as Error)?.name ?? 'unknown' }))
    .finally(() => pendingSettlements.delete(tracked));
  pendingSettlements.add(tracked);
}

/** Wait for in-flight settlements, at most `timeoutMs`. */
export async function drainSettlements(timeoutMs = 10_000): Promise<void> {
  if (!pendingSettlements.size) return;
  await Promise.race([Promise.allSettled([...pendingSettlements]), new Promise((resolve) => setTimeout(resolve, timeoutMs))]);
}

/** userId -> when a reservation last went through. Process-local; a miss only costs the slow path. */
const lastReserveOk = new Map<string, number>();
const SPECULATE_WINDOW_MS = 10 * 60_000;

function recentlyReserved(userId: string): boolean {
  if (process.env.SPECULATIVE_DISPATCH === 'false') return false;
  const at = lastReserveOk.get(userId);
  return at !== undefined && Date.now() - at < SPECULATE_WINDOW_MS;
}

/** The reservation if it has already settled; `true` while it is still running. */
async function settledOrPending(reservation: Promise<Reservation | null>): Promise<Reservation | true | null> {
  return Promise.race([reservation, new Promise<true>((resolve) => setImmediate(() => resolve(true)))]);
}

function markReserved(userId: string, ok: boolean): void {
  if (!ok) {
    lastReserveOk.delete(userId);
    return;
  }
  lastReserveOk.set(userId, Date.now());
  if (lastReserveOk.size > 50_000) lastReserveOk.clear();
}

/** A refused or out-of-credit key sits out this long before it is tried again. */
const KEY_REFUSED_COOLDOWN_MS = 10 * 60_000;

/** How long a rate-limited key sits out: the upstream's Retry-After (seconds or a date), else 60 s, within 5 s to 10 min. */
export function keyCooldownMs(retryAfter: string | null | undefined, now = Date.now()): number {
  const raw = retryAfter?.trim();
  let ms = 60_000;
  if (raw) {
    const seconds = Number(raw);
    const at = Date.parse(raw);
    if (Number.isFinite(seconds) && seconds > 0) ms = seconds * 1000;
    else if (!Number.isNaN(at)) ms = at - now;
  }
  return Math.min(10 * 60_000, Math.max(5_000, ms));
}

/** Max sequential attempts per request; read per call so tests can tune it. */
export function maxPoolAttempts(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MAX_POOL_ATTEMPTS;
  if (!raw) return DEFAULT_MAX_POOL_ATTEMPTS;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : DEFAULT_MAX_POOL_ATTEMPTS;
}

/** Retry-After is an integer number of seconds, clamped to [1, 120]. */
export function retryAfterSeconds(retryAfterMs: number | null | undefined): number {
  if (retryAfterMs == null || !Number.isFinite(retryAfterMs) || retryAfterMs <= 0) return 1;
  return Math.min(120, Math.max(1, Math.ceil(retryAfterMs / 1000)));
}

const isTimeoutError = (error: unknown): boolean =>
  (error as Error)?.name === 'TimeoutError' || String(error).includes('timeout');

/**
 * Appendix B attempt classification for thrown errors. Order matters:
 * a client abort wins over every other signal, then TTFB, then total timeout.
 */
export function classifyAttemptError(error: unknown, signal?: AbortSignal): UpstreamFailureKind {
  if (signal?.aborted) return 'client_abort';
  if ((error as Error)?.name === 'TtfbTimeoutError') return 'ttfb_timeout';
  if (isTimeoutError(error)) return 'timeout';
  return 'network';
}

function attemptOutcome(upstreamStatus: UpstreamErrorInput): string {
  return typeof upstreamStatus === 'number' ? `http_${upstreamStatus}` : upstreamStatus;
}

/** Reasons for every attempt that was followed by another one (i.e. caused failover). */
function failoverReasonsFrom(attempts: CompletionAttempt[]): string[] {
  return attempts.slice(0, -1).map((attempt) => attempt.outcome);
}

/**
 * Structured metrics on the existing logging channel (no metrics dependency).
 * Failover rate per model is derivable from the `[metrics] completion` lines.
 */
function logCompletionMetrics(input: {
  model: string;
  attempts: CompletionAttempt[];
  status: 'success' | 'error' | 'partial';
  errorType: string | null;
  servedProviderId: string;
}): void {
  const failover = input.attempts.length > 1;
  console.info('[metrics] completion', {
    model: input.model,
    attempts: input.attempts.length,
    failover,
    servedProviderId: input.servedProviderId,
    status: input.status,
    errorType: input.errorType,
  });
  if (failover) {
    console.info('[metrics] failover', {
      model: input.model,
      attempts: input.attempts.length,
      reasons: failoverReasonsFrom(input.attempts),
    });
  }
  if (input.status === 'partial' && input.errorType === 'client_disconnected') {
    console.warn('[metrics] client_disconnected_partial', {
      model: input.model,
      attempts: input.attempts.length,
    });
  }
}

/** Prompt text used only for the reservation estimate, matching the OpenAI edge. */
export function buildPromptText(body: Record<string, unknown>): string {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  let text = messages
    .map((raw) => {
      const message = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
      if (typeof message.content === 'string') return message.content;
      if (message.content != null) return JSON.stringify(message.content);
      if (message.tool_calls != null) return JSON.stringify(message.tool_calls);
      return '';
    })
    .join('\n');
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    text += '\n' + JSON.stringify(body.tools);
  }
  return text;
}

export function estimateBodyTokens(body: Record<string, unknown>): number {
  return estimatePromptTokens(buildPromptText(body));
}

/** Prompt estimate for sizing the reservation only (see estimatePromptTokensForReservation). */
export function estimateBodyTokensForReservation(body: Record<string, unknown>): number {
  return estimatePromptTokensForReservation(buildPromptText(body));
}

type AttemptResult =
  | {
      ok: true;
      res: Response;
      sanitized: { json: Record<string, unknown>; body: string } | null;
    }
  | {
      ok: false;
      norm: NormalizedError;
      failureKind: 'unreachable' | 'upstream';
      upstreamStatus: UpstreamErrorInput;
      error: string;
      res?: Response;
      /** Known usage from a post-200 body that failed validation (still a real upstream cost). */
      upstreamUsage?: { promptTokens: number; completionTokens: number; cachedTokens?: number };
    };

export async function startCompletion(input: StartCompletionInput): Promise<CompletionResult> {
  const { requestId, userId, apiKeyId, app } = input.auth;
  const startedAt = Date.now();
  const publicModelId = input.publicModelId;
  const wantsStream = input.wantsStream;

  let plan: RoutePlan;
  try {
    const planPromptTokens =
      input.promptTokens ?? (input.body ? estimateBodyTokensForReservation(input.body) : 0);
    const created = await createRoutePlan(publicModelId, {
      requiredCapabilities: input.requiredCapabilities,
      promptTokens: planPromptTokens,
      stickyKey: input.stickyKey,
    });
    if (created.kind === 'not_found') {
      logRequest({
        requestId,
        userId,
        apiKeyId,
        modelAlias: publicModelId,
        resolvedModelId: null,
        providerName: null,
        servedProviderId: null,
        servedProviderModelId: null,
        attempts: 0,
        failoverReasons: [],
        attemptLatenciesMs: [],
        promptTokens: null,
        completionTokens: null,
        creditsConsumed: null,
        latencyMs: Date.now() - startedAt,
        gatewayLatencyMs: Date.now() - startedAt,
        status: 'error',
        errorType: 'model_not_found',
        streamed: wantsStream,
      });
      return {
        kind: 'refusal',
        reason: 'model_not_found',
        route: null,
        message: `model '${publicModelId}' not found or unavailable`,
      };
    }
    plan = created.plan;
  } catch (error) {
    // No snapshot has ever loaded: Neon is unreachable and there is no stale copy.
    console.error('[completion] routing unavailable', {
      requestId,
      name: (error as Error)?.name ?? 'unknown',
    });
    logRequest({
      requestId,
      userId,
      apiKeyId,
      modelAlias: publicModelId,
      resolvedModelId: null,
      providerName: null,
      servedProviderId: null,
      servedProviderModelId: null,
      attempts: 0,
      failoverReasons: [],
      attemptLatenciesMs: [],
      promptTokens: null,
      completionTokens: null,
      creditsConsumed: null,
      latencyMs: Date.now() - startedAt,
      gatewayLatencyMs: Date.now() - startedAt,
      status: 'error',
      errorType: 'routing_unavailable',
      streamed: wantsStream,
    });
    return {
      kind: 'refusal',
      reason: 'routing_unavailable',
      route: null,
      message: 'routing unavailable',
    };
  }

  input.onPlan?.(plan);

  let route = await plan.next();
  if (!route) {
    // No reservation exists yet, so there is nothing to release.
    if (plan.unsupportedCapabilities.length > 0) {
      // The model exists and has usable providers, but none of them can serve the
      // tools this request uses. This is a client-request problem (400), not a provider
      // configuration/availability problem. Images never end up here: a model that cannot
      // read them is still served, with the images replaced by a note (domain/images.ts).
      const capabilities = [...plan.unsupportedCapabilities];
      logRequest({
        requestId,
        userId,
        apiKeyId,
        modelAlias: publicModelId,
        resolvedModelId: plan.modelId,
        providerName: null,
        servedProviderId: null,
        servedProviderModelId: null,
        attempts: 0,
        failoverReasons: [],
        attemptLatenciesMs: [],
        promptTokens: null,
        completionTokens: null,
        creditsConsumed: null,
        latencyMs: Date.now() - startedAt,
        gatewayLatencyMs: Date.now() - startedAt,
        status: 'error',
        errorType: 'unsupported_capability',
        streamed: wantsStream,
      });
      return {
        kind: 'refusal',
        reason: 'unsupported_capability',
        route: null,
        message: `model does not support ${capabilities.join(' or ')}`,
        capabilities,
      };
    }

    if (plan.promptTooLong) {
      logRequest({
        requestId,
        userId,
        apiKeyId,
        modelAlias: publicModelId,
        resolvedModelId: plan.modelId,
        providerName: null,
        servedProviderId: null,
        servedProviderModelId: null,
        attempts: 0,
        failoverReasons: [],
        attemptLatenciesMs: [],
        promptTokens: null,
        completionTokens: null,
        creditsConsumed: null,
        latencyMs: Date.now() - startedAt,
        gatewayLatencyMs: Date.now() - startedAt,
        status: 'error',
        errorType: 'prompt_too_long',
        streamed: wantsStream,
      });
      return {
        kind: 'refusal',
        reason: 'prompt_too_long',
        route: null,
        message: 'prompt is too long for this pool',
      };
    }

    if (plan.candidateCount === 0) {
      logRequest({
        requestId,
        userId,
        apiKeyId,
        modelAlias: publicModelId,
        resolvedModelId: plan.modelId,
        providerName: null,
        servedProviderId: null,
        servedProviderModelId: null,
        attempts: 0,
        failoverReasons: [],
        attemptLatenciesMs: [],
        promptTokens: null,
        completionTokens: null,
        creditsConsumed: null,
        latencyMs: Date.now() - startedAt,
        gatewayLatencyMs: Date.now() - startedAt,
        status: 'error',
        errorType: 'provider_not_configured',
        streamed: wantsStream,
      });
      return {
        kind: 'refusal',
        reason: 'provider_not_configured',
        route: null,
        message: 'provider credential not configured',
      };
    }

    const retryAfterMs = plan.retryAfterMs();
    logRequest({
      requestId,
      userId,
      apiKeyId,
      modelAlias: publicModelId,
      resolvedModelId: plan.modelId,
      providerName: null,
      servedProviderId: null,
      servedProviderModelId: null,
      attempts: 0,
      failoverReasons: [],
      attemptLatenciesMs: [],
      promptTokens: null,
      completionTokens: null,
      creditsConsumed: null,
      latencyMs: Date.now() - startedAt,
      gatewayLatencyMs: Date.now() - startedAt,
      status: 'error',
      errorType: 'provider_unavailable',
      streamed: wantsStream,
    });
    return {
      kind: 'refusal',
      reason: 'provider_unavailable',
      route: null,
      message: 'provider unavailable',
      retryAfterMs,
    };
  }

  const isPool = plan.poolId !== null;
  const rawRequestedMaxTokens =
    input.requestedMaxTokens !== undefined
      ? input.requestedMaxTokens
      : input.body
        ? requestedOutputCap(input.body)
        : null;
  const reservedOutputCap = isPool
    ? reserveOutputCap({
        promptTokens: input.promptTokens ?? 0,
        requestedMaxTokens: rawRequestedMaxTokens,
        modelContextLength: plan.contextLength,
        hardReserveCap: hardReserveCap(),
        pricing: plan.pricing,
      })
    : null;
  const originalBody = input.prepareBody
    ? input.prepareBody(route, reservedOutputCap ?? undefined)
    : input.body;
  if (!originalBody) throw new Error('startCompletion requires body or prepareBody');
  /** A candidate that cannot read images gets the request with a note in their place. */
  const forRoute = (candidate: ResolvedRoute, body: Record<string, unknown>) =>
    candidate.supportsVision ? body : stripImages(body);
  /** Pool requests send the reserved output cap on every attempt, even when the client sent none. */
  const prepareAttemptBody = (candidate: ResolvedRoute, body: Record<string, unknown>) => {
    const routed = forRoute(candidate, body);
    if (reservedOutputCap == null) return routed;
    const capped = { ...routed };
    setOutputCap(capped, reservedOutputCap);
    return capped;
  };
  const initialBody = prepareAttemptBody(route, originalBody);
  const sentNewImage = lastMessageHasImage(originalBody);

  /** Dispatch one candidate. For non-stream, read and validate the body here so it can fail over. */
  const attemptOnce = async (
    candidate: ResolvedRoute,
    candidateBody: Record<string, unknown>,
    signal: AbortSignal | undefined = input.signal,
  ): Promise<AttemptResult> => {
    let res: Response;
    try {
      res = await callProvider({
        route: candidate,
        body: candidateBody,
        stream: wantsStream,
        signal,
        totalTimeoutMs: input.totalTimeoutMs,
        ttfbTimeoutMs: input.ttfbTimeoutMs,
      });
    } catch (error) {
      // No response headers within the total budget means nothing reached the client yet, so it fails over
      // like a missed first byte instead of ending the request with a gateway timeout.
      const thrown = classifyAttemptError(error, signal);
      const kind = thrown === 'timeout' ? 'ttfb_timeout' : thrown;
      const norm = normalizeUpstreamError(kind);
      // Internal only: never log prompts, headers or credentials.
      console.error('[gateway] upstream error', {
        requestId,
        kind,
        name: (error as Error)?.name ?? 'unknown',
      });
      return {
        ok: false,
        norm,
        failureKind: 'unreachable',
        upstreamStatus: kind,
        error: String(error),
      };
    }

    if (!res.ok) {
      // Internal only: status is never returned to the client.
      const errText = await res.text().catch(() => '');
      // Internal only. A 4xx message says which field the upstream refused (e.g. "parallel_tool_calls is not
      // supported"); without it a failed provider call cannot be debugged. Capped short so it cannot carry a whole prompt.
      console.warn('[gateway] upstream status', {
        requestId,
        provider: candidate.providerName,
        status: res.status,
        ...(res.status >= 400 && res.status < 500 ? { detail: errText.slice(0, 300) } : {}),
      });
      const norm = normalizeUpstreamError(res.status, errText);
      return {
        ok: false,
        norm,
        failureKind: 'upstream',
        upstreamStatus: res.status,
        error: `upstream ${res.status}: ${errText.slice(0, 500)}`,
        res,
      };
    }

    if (wantsStream) return { ok: true, res, sanitized: null };

    let text: string;
    try {
      text = await res.text();
    } catch (error) {
      const kind = classifyAttemptError(error, signal);
      const norm = normalizeUpstreamError(kind);
      console.error('[gateway] upstream body read failed', {
        requestId,
        kind,
        name: (error as Error)?.name ?? 'unknown',
      });
      return {
        ok: false,
        norm,
        failureKind: 'unreachable',
        upstreamStatus: kind,
        error: String(error),
        res,
      };
    }

    const sanitized = sanitizeCompletionBody(text, publicModelId);
    if (!sanitized.ok) {
      // Never keep or echo the unusable upstream text.
      return {
        ok: false,
        norm: normalizeUpstreamError('invalid_body'),
        failureKind: 'upstream',
        upstreamStatus: 'invalid_body',
        error: `invalid upstream body: ${sanitized.reason}`,
        res,
      };
    }

    if (input.validateNonStreamBody) {
      try {
        input.validateNonStreamBody(sanitized.json);
      } catch {
        const rawUsage = sanitized.json.usage;
        const usage =
          typeof rawUsage === 'object' && rawUsage !== null
            ? (rawUsage as { prompt_tokens?: unknown; completion_tokens?: unknown })
            : null;
        const upstreamUsage =
          typeof usage?.prompt_tokens === 'number' && typeof usage?.completion_tokens === 'number'
            ? {
                promptTokens: usage.prompt_tokens,
                completionTokens: usage.completion_tokens,
                cachedTokens: readCachedTokensFromUsage(rawUsage),
              }
            : undefined;
        return {
          ok: false,
          norm: normalizeUpstreamError('invalid_body'),
          failureKind: 'upstream',
          upstreamStatus: 'invalid_body',
          error: 'invalid upstream body: unusable response',
          res,
          ...(upstreamUsage ? { upstreamUsage } : {}),
        };
      }
    }

    return { ok: true, res, sanitized };
  };

  const promptTokens = estimateBodyTokens(initialBody);
  const reservationPromptTokens = isPool
    ? estimateBodyTokensForReservation(initialBody) +
      countImages(originalBody) * (plan.maxImageTokenAllowance ?? 0)
    : estimateBodyTokensForReservation(initialBody);
  const reservationRequestedMaxTokens = isPool
    ? rawRequestedMaxTokens
    : requestedOutputCap(initialBody);
  // The reservation is a transaction of several round trips to the database, so it adds a few hundred
  // milliseconds before anything is dispatched. For a user whose last reservation went through, the
  // request is dispatched and streamed while it runs. If it is then refused, the upstream call is aborted
  // and the request is not charged, so a user whose balance has just run out gets at most that short
  // window of output for free. Pool requests never speculate: they always wait for the reservation.
  const speculative = !isPool && recentlyReserved(userId);
  const speculate = new AbortController();
  const attemptSignal = speculative
    ? input.signal
      ? AbortSignal.any([input.signal, speculate.signal])
      : speculate.signal
    : input.signal;
  const firstAttempt = speculative ? attemptOnce(route, initialBody, attemptSignal) : null;
  let reserveError: unknown = null;
  const reservationP: Promise<Reservation | null> = reserve({
    userId,
    apiKeyId,
    model: { id: isPool ? null : plan.modelId, contextLength: plan.contextLength, pricing: plan.pricing },
    promptTokens: reservationPromptTokens,
    requestedMaxTokens: reservationRequestedMaxTokens,
    requestId,
    modelAgnosticOnly: isPool,
  }).then(
    (reservation) => {
      markReserved(userId, true);
      return reservation;
    },
    (error: unknown) => {
      reserveError = error;
      speculate.abort();
      if (error instanceof InsufficientCreditsError) markReserved(userId, false);
      else console.error('[billing] reserve failed', { requestId, name: (error as Error)?.name, code: (error as { code?: string })?.code });
      return null;
    },
  );
  const firstRoute = route;
  const refuse = (): CompletionRefusal => {
    const error = reserveError;
    if (!(error instanceof InsufficientCreditsError)) throw error;
    const refusal = billingRefusal(error, firstRoute);
    logRequest({
      requestId,
      userId,
      apiKeyId,
      modelAlias: publicModelId,
      resolvedModelId: plan.modelId,
      providerName: firstRoute.providerName,
      servedProviderId: null,
      servedProviderModelId: null,
      attempts: 0,
      failoverReasons: [],
      attemptLatenciesMs: [],
      promptTokens,
      completionTokens: 0,
      creditsConsumed: 0,
      latencyMs: Date.now() - startedAt,
      gatewayLatencyMs: Date.now() - startedAt,
      status: 'error',
      errorType: refusal.reason,
      streamed: wantsStream,
    });
    logCompletionMetrics({
      model: publicModelId,
      attempts: [],
      status: 'error',
      errorType: refusal.reason,
      servedProviderId: firstRoute.providerId,
    });
    return refusal;
  };
  if (!speculative && !(await reservationP)) return refuse();

  const gatewayLatencyMs = Date.now() - startedAt;

  const maxAttempts = plan.maxAttempts ?? maxPoolAttempts();
  const attempts: CompletionAttempt[] = [];
  let lastFailure: Extract<AttemptResult, { ok: false }> & { route: ResolvedRoute } | null = null;
  let success: Extract<AttemptResult, { ok: true }> | null = null;
  let currentBody = initialBody;

  let pendingFirst = firstAttempt;
  for (;;) {
    const attemptStartedAt = pendingFirst ? startedAt : Date.now();
    const outcome = await (pendingFirst ?? attemptOnce(route, currentBody, attemptSignal));
    pendingFirst = null;
    const latencyMs = Date.now() - attemptStartedAt;

    if (outcome.ok) {
      attempts.push({
        providerId: route.providerId,
        providerModelId: route.providerModelId,
        outcome: 'success',
        latencyMs,
      });
      await recordSuccess(route.providerId, route.providerModelId);
      success = outcome;
      break;
    }

    attempts.push({
      providerId: route.providerId,
      providerModelId: route.providerModelId,
      outcome: attemptOutcome(outcome.upstreamStatus),
      latencyMs,
    });
    lastFailure = { ...outcome, route };

    // The provider cannot read the image although its entry claims it can: ask it again without one. Done before
    // any circuit bookkeeping, so a half-open probe keeps its slot for the retry.
    if (outcome.norm.code === 'unsupported_capability' && route.supportsVision && !attemptSignal?.aborted) {
      const textOnly = stripImages(currentBody);
      if (textOnly !== currentBody) {
        await outcome.res?.body?.cancel().catch(() => {});
        route = { ...route, supportsVision: false };
        currentBody = textOnly;
        continue;
      }
    }

    // A rate limit or a refused/empty key is about that key, not the provider: with other keys on the
    // provider, cool just this key so later requests skip it, and leave the provider's circuit alone.
    // Once every key of the provider is cooling, it is the provider failing, and the circuit counts it.
    const keyLevel =
      route.keyCount > 1 &&
      (outcome.norm.code === 'provider_rate_limited' || outcome.norm.code === 'provider_auth_failed') &&
      coolDownKey(
        route,
        outcome.norm.code === 'provider_rate_limited' ? keyCooldownMs(outcome.res?.headers.get('retry-after')) : KEY_REFUSED_COOLDOWN_MS,
      );

    // Exactly once per attempt.
    if (outcome.norm.countAsFailure && !keyLevel) {
      const beforeFailure = await getCircuitState(route.providerId, route.providerModelId);
      await recordFailure(route.providerId, route.providerModelId);
      if (beforeFailure.state !== 'open') {
        const afterFailure = await getCircuitState(route.providerId, route.providerModelId);
        if (afterFailure.state === 'open') {
          console.warn('[metrics] circuit_open', {
            model: publicModelId,
            providerId: route.providerId,
          });
        }
      }
    } else if (route.isTrial) {
      // The outcome neither succeeded nor failed the provider: free the half-open slot.
      await releaseTrial(route.providerId, route.providerModelId);
    }

    if (outcome.norm.alert) {
      fireProviderAlert(input, requestId, route, outcome.upstreamStatus, outcome.norm.code);
    }

    if (outcome.res) await outcome.res.body?.cancel().catch(() => {});

    if (!outcome.norm.failover || attemptSignal?.aborted || attempts.length >= maxAttempts) break;

    const next = await plan.next();
    if (!next) break; // return the last failure's envelope
    route = next;
    currentBody = prepareAttemptBody(
      route,
      input.prepareBody ? input.prepareBody(route, reservedOutputCap ?? undefined) : originalBody,
    );
  }

  const servedRoute = route;

  const fail = async (failure: {
    route: ResolvedRoute;
    norm: NormalizedError;
    failureKind: 'unreachable' | 'upstream';
    upstreamStatus: UpstreamErrorInput;
    error: string;
    res?: Response;
    upstreamUsage?: { promptTokens: number; completionTokens: number; cachedTokens?: number };
  }): Promise<CompletionFailure | CompletionRefusal> => {
    const reservation = await reservationP;
    if (!reservation) return refuse();
    let retryAfterSec: number | undefined;
    if (failure.upstreamStatus === 429 || failure.norm.httpStatus === 429) {
      const raw = failure.res?.headers.get('retry-after')?.trim();
      if (raw) {
        const asNum = Number(raw);
        if (Number.isFinite(asNum) && asNum > 0) {
          retryAfterSec = Math.min(120, Math.max(1, Math.ceil(asNum)));
        } else {
          const parsedDate = Date.parse(raw);
          if (!Number.isNaN(parsedDate)) {
            retryAfterSec = Math.min(120, Math.max(1, Math.ceil((parsedDate - Date.now()) / 1000)));
          }
        }
      }
      if (retryAfterSec === undefined) retryAfterSec = 5;
    }

    const settlePromptTokens = failure.upstreamUsage?.promptTokens ?? promptTokens;
    const settleCompletionTokens = failure.upstreamUsage?.completionTokens ?? 0;
    const settleCachedTokens = failure.upstreamUsage?.cachedTokens ?? 0;
    const settleRes = await settle({
      reservation,
      app,
      userId,
      servedModelId: failure.route.modelId,
      providerId: failure.route.providerId,
      poolId: failure.route.poolId,
      promptTokens: settlePromptTokens,
      completionTokens: settleCompletionTokens,
      cachedTokens: settleCachedTokens,
      pricing: failure.route.pricing,
      upstreamPricing: failure.route.upstreamPricing,
      requestId,
      status: 'error',
      error: failure.error,
      latencyMs: Date.now() - startedAt,
      streamed: wantsStream,
      recordUpstreamCost: failure.upstreamUsage !== undefined,
    });
    const alertModel = failure.route.poolId
      ? `pool:${plan.poolSlug ?? publicModelId} (${failure.route.servedPublicModelId})`
      : publicModelId;
    if (
      !settleRes.unlimitedPass &&
      settleRes.upstreamCostCredits != null &&
      settleRes.actualCredits < settleRes.upstreamCostCredits
    ) {
      void alertNegativeMargin(alertModel, settleRes.actualCredits, settleRes.upstreamCostCredits);
    }
    logRequest({
      requestId,
      userId,
      apiKeyId,
      modelAlias: publicModelId,
      resolvedModelId: failure.route.modelId,
      providerName: failure.route.providerName,
      servedProviderId: failure.route.providerId,
      servedProviderModelId: failure.route.providerModelId,
      attempts: attempts.length,
      failoverReasons: failoverReasonsFrom(attempts),
      attemptLatenciesMs: attempts.map((attempt) => attempt.latencyMs),
      promptTokens: settlePromptTokens,
      completionTokens: settleCompletionTokens,
      creditsConsumed: settleRes.actualCredits,
      latencyMs: Date.now() - startedAt,
      gatewayLatencyMs,
      status: 'error',
      errorType: failure.norm.code,
      streamed: wantsStream,
    });
    logCompletionMetrics({
      model: publicModelId,
      attempts,
      status: 'error',
      errorType: failure.norm.code,
      servedProviderId: failure.route.providerId,
    });
    return {
      kind: 'failure',
      route: failure.route,
      norm: failure.norm,
      failureKind: failure.failureKind,
      upstreamStatus: failure.upstreamStatus,
      ...(retryAfterSec !== undefined ? { retryAfterSeconds: retryAfterSec } : {}),
    };
  };

  // A whole non-stream body could not be taken back, so it waits for the reservation; a stream starts
  // now and is cut if the reservation is refused later.
  if (success && !(wantsStream ? await settledOrPending(reservationP) : await reservationP)) {
    // Refused before the response went out: nothing reaches the client.
    await success.res.body?.cancel().catch(() => {});
    return refuse();
  }

  if (!success) {
    // The first candidate always exists here (handled above), so a failure must exist too.
    if (!lastFailure) throw new Error('completion failed without an attempt');
    return fail(lastFailure);
  }

  const finalize = async (metrics: FinalizeInput): Promise<FinalizedCompletion> => {
    // Null only when a speculative request was refused mid-stream: the stream was cut and nothing is charged.
    const reservation = await reservationP;
    const status = reservation ? (metrics.status ?? 'success') : 'error';
    const settleRes = !reservation
      ? { actualCredits: 0, upstreamCostCredits: null, unlimitedPass: false }
      : await settle({
      reservation,
      app,
      userId,
      servedModelId: servedRoute.modelId,
      providerId: servedRoute.providerId,
      poolId: servedRoute.poolId,
      promptTokens: metrics.promptTokens,
      completionTokens: metrics.completionTokens,
      cachedTokens: metrics.cachedTokens ?? 0,
      pricing: servedRoute.pricing,
      upstreamPricing: servedRoute.upstreamPricing,
      requestId,
      status,
      error: metrics.error ?? null,
      latencyMs: metrics.latencyMs,
      streamed: metrics.streamed,
      recordUpstreamCost: metrics.recordUpstreamCost,
    });
    if (reservation?.sourceType === 'balance') void notifyLowBalance(userId);
    const alertModel = servedRoute.poolId
      ? `pool:${plan.poolSlug ?? publicModelId} (${servedRoute.servedPublicModelId})`
      : publicModelId;
    if (
      !settleRes.unlimitedPass &&
      settleRes.upstreamCostCredits != null &&
      settleRes.actualCredits < settleRes.upstreamCostCredits
    ) {
      void alertNegativeMargin(alertModel, settleRes.actualCredits, settleRes.upstreamCostCredits);
    }
    const refusal =
      reserveError instanceof InsufficientCreditsError ? billingRefusal(reserveError, firstRoute) : null;
    logRequest({
      requestId,
      userId,
      apiKeyId,
      modelAlias: publicModelId,
      resolvedModelId: servedRoute.modelId,
      providerName: servedRoute.providerName,
      servedProviderId: servedRoute.providerId,
      servedProviderModelId: servedRoute.providerModelId,
      attempts: attempts.length,
      failoverReasons: failoverReasonsFrom(attempts),
      attemptLatenciesMs: attempts.map((attempt) => attempt.latencyMs),
      promptTokens: metrics.promptTokens,
      completionTokens: metrics.completionTokens,
      creditsConsumed: settleRes.actualCredits,
      latencyMs: metrics.latencyMs,
      gatewayLatencyMs,
      status,
      errorType: reservation
        ? (metrics.errorType ?? null)
        : refusal?.reason ?? 'billing_unavailable',
      streamed: metrics.streamed,
    });
    logCompletionMetrics({
      model: publicModelId,
      attempts,
      status,
      errorType: refusal?.reason ?? metrics.errorType ?? null,
      servedProviderId: servedRoute.providerId,
    });
    if (servedRoute.poolId && (status === 'success' || status === 'partial')) {
      const poolId = servedRoute.poolId;
      const poolWrites: Promise<unknown>[] = [];
      if (plan.poolShareWindowMinutes != null) {
        poolWrites.push(
          recordPoolShareServe({
            poolId,
            modelId: servedRoute.modelId,
            shareWindowMinutes: plan.poolShareWindowMinutes,
          }),
        );
      }
      if (input.stickyKey && plan.poolStickyTtlSeconds != null && plan.poolStickyTtlSeconds > 0) {
        poolWrites.push(writeStickyModel(input.stickyKey, servedRoute.modelId, plan.poolStickyTtlSeconds));
      }
      if (poolWrites.length > 0) await Promise.allSettled(poolWrites);
    }
    return settleRes;
  };

  return {
    kind: 'success',
    route: servedRoute,
    upstream: success.res,
    // What a provider that reports no usage is billed for: the body it was sent, not the one before images went.
    promptTokens: currentBody === initialBody ? promptTokens : estimateBodyTokens(currentBody),
    gatewayLatencyMs,
    body: currentBody,
    sanitized: success.sanitized,
    notice: !servedRoute.supportsVision && sentNewImage ? IMAGE_NOTICE : null,
    attempts,
    reserveRefusal: async () => {
      await reservationP;
      return reserveError instanceof InsufficientCreditsError ? billingRefusal(reserveError, firstRoute) : null;
    },
    estimateCharge: async (chargeInput) => {
      const reservation = await reservationP;
      if (!reservation) return 0;
      return computeSettledCharge({
        promptTokens: chargeInput.promptTokens,
        completionTokens: chargeInput.completionTokens,
        cachedTokens: chargeInput.cachedTokens ?? 0,
        pricing: servedRoute.pricing,
        status: chargeInput.status ?? 'success',
        estimatedCredits: reservation.estimatedCredits,
        unlimitedPass: reservation.unlimitedPass,
      });
    },
    finalize,
  };
}

/** Fire-and-forget provider alert. 1F owns the rate-limited implementation. */
function fireProviderAlert(
  input: StartCompletionInput,
  requestId: string,
  route: ResolvedRoute,
  upstreamStatus: UpstreamErrorInput,
  code: string,
): void {
  if (!input.onProviderAlert) return;
  try {
    void Promise.resolve(
      input.onProviderAlert({
        requestId,
        providerId: route.providerId,
        providerName: route.providerName,
        upstreamStatus,
        code,
      }),
    ).catch((error) => {
      console.error('[completion] provider alert hook failed', {
        requestId,
        name: (error as Error)?.name ?? 'unknown',
      });
    });
  } catch (error) {
    console.error('[completion] provider alert hook threw', {
      requestId,
      name: (error as Error)?.name ?? 'unknown',
    });
  }
}
