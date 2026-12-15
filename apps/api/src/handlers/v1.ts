import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { streamSSE } from 'hono/streaming';
import { chatCompletionRequestSchema } from '@morphic/shared/types';
import { estimatePromptTokens } from '@morphic/shared/credits';
import { normalizeModelId } from '@morphic/shared/models';
import {
  estimateBodyTokensForReservation,
  finalizeLater,
  startCompletion,
  retryAfterSeconds,
  type CompletionRefusal,
} from '../domain/completion';
import {
  findSnapshotModelPricing,
  resolveActivePoolId,
  routableModelIds,
  routablePools,
  UpstreamIdleTimeoutError,
} from '../domain/router';
import { idleTimeoutMessage, warnStreamBroke, type StreamBreakReason } from '../domain/stream-break';
import { clientErrorMessage, TEMPORARILY_UNAVAILABLE } from '../domain/client-messages';
import { logRequest } from '../middleware/logger';
import { appFromRequest } from '../lib/app-attribution';
import { normalizeRequest } from '../domain/normalize';
import { readCachedTokensFromUsage } from '../domain/openai-usage';
import { buildPoolStickyKey, stickyTextsFromOpenAiMessages } from '../domain/pool-state';
import { detectOpenAiCapabilities } from '../domain/provider-capabilities';
import { createOpenAiStreamFinalizer, heartbeatMs, startHeartbeat } from '../domain/stream-finalize';
import { createSseSanitizer } from '../lib/sse-sanitize';
import { alertProviderProblem } from '../lib/alert';
import { rejectMultiplierParams, unifyOutputCap } from '../domain/request-guards';

const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024; // PRD §14.1
// GATEWAY_MAX_BODY_BYTES lowers it on small hosts (e.g. a 2 GB VPS); the default stays 10 MB.
export const MAX_BODY_BYTES = (() => {
  const value = Number(process.env.GATEWAY_MAX_BODY_BYTES ?? DEFAULT_MAX_BODY_BYTES);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : DEFAULT_MAX_BODY_BYTES;
})();

export const MAX_MESSAGES = (() => {
  const value = Number(process.env.MAX_MESSAGES ?? 2000);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 2000;
})(); // Per-request cap for both protocols.

export const NORMALIZE_OPENAI = process.env.NORMALIZE_OPENAI !== 'false';

/** Anthropic-edge alias exposed to Claude clients; the route maps it to ANTHROPIC_DEFAULT_MODEL. */
export const CLAUDE_ALIAS_ID = 'claude-sonnet-4-5';

function anthropicEnabled(): boolean {
  return process.env.ANTHROPIC_ENABLED === 'true';
}

function anthropicDefaultModel(): string | undefined {
  return process.env.ANTHROPIC_DEFAULT_MODEL?.trim();
}

export interface ClaudeAliasModelEntry {
  id: string;
  object: 'model';
  created: number;
  owned_by: string;
  display_name: string;
  context_length: number;
  capabilities: string[];
  status: 'active';
  replacement_model_alias: string | null;
  type: 'model';
  /** Present only when ANTHROPIC_DEFAULT_MODEL resolves to a model in the snapshot. */
  pricing?: { input_credits_per_1m: number; output_credits_per_1m: number };
}

export function claudeAliasEntry(
  pricing?: { input_credits_per_1m: number; output_credits_per_1m: number },
): ClaudeAliasModelEntry {
  return {
    id: CLAUDE_ALIAS_ID,
    object: 'model',
    created: 0,
    owned_by: 'morphic',
    display_name: 'Claude Sonnet 4.5 (alias)',
    context_length: 200_000,
    capabilities: ['tools', 'vision', 'reasoning'],
    status: 'active',
    replacement_model_alias: anthropicDefaultModel() ?? null,
    type: 'model',
    ...(pricing ? { pricing } : {}),
  };
}

async function claudeAliasEntryFromSnapshot(): Promise<ClaudeAliasModelEntry> {
  const configured = anthropicDefaultModel();
  const resolved = configured ? await findSnapshotModelPricing(configured) : null;
  return claudeAliasEntry(
    resolved
      ? {
          input_credits_per_1m: resolved.inputCreditsPer1m,
          output_credits_per_1m: resolved.outputCreditsPer1m,
        }
      : undefined,
  );
}

type ModelListEntry = {
  id: string;
  object: 'model';
  created: number;
  owned_by: string;
  display_name: string;
  context_length: number;
  capabilities: string[];
  status: string;
  replacement_model_alias: string | null;
  type: 'model' | 'pool';
  pricing?: { input_credits_per_1m: number; output_credits_per_1m: number };
};

// Clients such as opencode list models on every start. The list is rebuilt when the router snapshot reloads
// (catalog edits) or after 30 s, whichever comes first.
const MODEL_LIST_TTL_MS = 30_000;
let modelListCache: { at: number; snapshotAt: number; data: ModelListEntry[] } | null = null;

/**
 * Lists the models a request can be routed to right now (active or deprecated, with a usable provider), so a
 * client never picks a model that can only fail.
 */
export async function handleListModels(c: Context): Promise<Response> {
  const routable = await routableModelIds();
  if (!modelListCache || modelListCache.snapshotAt !== routable.snapshotAt || Date.now() - modelListCache.at > MODEL_LIST_TTL_MS) {
    const { db, schema: s } = await import('@morphic/db');
    const { inArray } = await import('drizzle-orm');
    const [rows, pools] = await Promise.all([
      db
        .select({
          id: s.models.publicModelId,
          displayName: s.models.displayName,
          contextLength: s.models.contextLength,
          capabilities: s.models.capabilities,
          inputCreditsPer1m: s.models.inputCreditsPer1m,
          outputCreditsPer1m: s.models.outputCreditsPer1m,
          status: s.models.status,
          replacementModelAlias: s.models.replacementModelAlias,
        })
        .from(s.models)
        .where(inArray(s.models.status, ['active', 'deprecated'])),
      routablePools(),
    ]);
    const modelEntries: ModelListEntry[] = rows
      .filter((m) => routable.ids.has(m.id))
      .map((m) => ({
        id: m.id,
        object: 'model' as const,
        created: 0,
        owned_by: 'morphic',
        display_name: m.displayName,
        context_length: m.contextLength,
        capabilities: m.capabilities,
        status: m.status,
        replacement_model_alias: m.replacementModelAlias,
        type: 'model' as const,
        pricing: {
          input_credits_per_1m: m.inputCreditsPer1m,
          output_credits_per_1m: m.outputCreditsPer1m,
        },
      }));
    const poolEntries: ModelListEntry[] = pools.entries.map((pool) => ({
      id: pool.slug,
      object: 'model' as const,
      created: 0,
      owned_by: 'morphic',
      display_name: pool.displayName,
      context_length: pool.contextLength,
      capabilities: pool.capabilities,
      status: 'active',
      replacement_model_alias: null,
      type: 'pool' as const,
      pricing: {
        input_credits_per_1m: pool.inputCreditsPer1m,
        output_credits_per_1m: pool.outputCreditsPer1m,
      },
    }));
    modelListCache = {
      at: Date.now(),
      snapshotAt: routable.snapshotAt,
      data: [...modelEntries, ...poolEntries],
    };
  }

  const data = [...modelListCache.data];
  // Additive Anthropic alias whenever the edge is enabled; priced from its resolved model when present.
  if (anthropicEnabled()) data.unshift(await claudeAliasEntryFromSnapshot());

  return c.json({ object: 'list' as const, data }, 200);
}

/**
 * Retrieves details for a specific model by identifier or alias.
 */
export async function handleGetModel(c: Context): Promise<Response> {
  const modelId = c.req.param('id');
  if (!modelId) {
    return c.json(
      { error: { message: 'model id is required', type: 'invalid_request_error', code: 'missing_model_id' } },
      400,
    );
  }
  if (modelId === CLAUDE_ALIAS_ID && anthropicEnabled()) {
    return c.json(await claudeAliasEntryFromSnapshot(), 200);
  }
  const { db, schema: s } = await import('@morphic/db');
  const { eq, and, inArray } = await import('drizzle-orm');
  const [m] = await db
    .select({
      id: s.models.publicModelId,
      displayName: s.models.displayName,
      contextLength: s.models.contextLength,
      capabilities: s.models.capabilities,
      inputCreditsPer1m: s.models.inputCreditsPer1m,
      outputCreditsPer1m: s.models.outputCreditsPer1m,
      status: s.models.status,
      replacementModelAlias: s.models.replacementModelAlias,
    })
    .from(s.models)
    .where(
      and(
        eq(s.models.publicModelId, modelId),
        inArray(s.models.status, ['active', 'deprecated']),
      ),
    )
    .limit(1);

  if (!m) {
    const pools = await routablePools();
    const normalized = normalizeModelId(modelId);
    const pool = pools.entries.find((entry) => normalizeModelId(entry.slug) === normalized);
    if (!pool) {
      return c.json(
        { error: { message: `model '${modelId}' not found`, type: 'invalid_request_error', code: 'model_not_found' } },
        404,
      );
    }
    return c.json({
      id: pool.slug,
      object: 'model' as const,
      created: 0,
      owned_by: 'morphic',
      display_name: pool.displayName,
      context_length: pool.contextLength,
      capabilities: pool.capabilities,
      status: 'active',
      replacement_model_alias: null,
      type: 'pool' as const,
      pricing: {
        input_credits_per_1m: pool.inputCreditsPer1m,
        output_credits_per_1m: pool.outputCreditsPer1m,
      },
    }, 200);
  }

  return c.json({
    id: m.id,
    object: 'model' as const,
    created: 0,
    owned_by: 'morphic',
    display_name: m.displayName,
    context_length: m.contextLength,
    capabilities: m.capabilities,
    status: m.status,
    replacement_model_alias: m.replacementModelAlias,
    type: 'model' as const,
    pricing: {
      input_credits_per_1m: m.inputCreditsPer1m,
      output_credits_per_1m: m.outputCreditsPer1m,
    },
  }, 200);
}

/**
 * Handles chat completion requests with failover, normalization, SSE streaming, and billing.
 */
export async function handleChatCompletions(c: Context): Promise<Response> {
  const requestId = c.get('requestId');
  const startedAt = Date.now();
  const { keyId, userId } = c.get('apiKey');

  let parsed: ReturnType<typeof chatCompletionRequestSchema.safeParse>;
  let rawBody: Record<string, unknown> | null = null;
  try {
    const raw: unknown = await c.req.json();
    rawBody = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
    parsed = chatCompletionRequestSchema.safeParse(raw);
  } catch {
    logRequest({
      requestId,
      userId,
      apiKeyId: keyId,
      modelAlias: 'unknown',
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
      errorType: 'invalid_json',
      streamed: false,
    });
    return c.json(
      { error: { message: 'invalid json body', type: 'invalid_request_error', code: 'invalid_json' } },
      400,
    );
  }
  if (!parsed.success) {
    logRequest({
      requestId,
      userId,
      apiKeyId: keyId,
      modelAlias: 'unknown',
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
      errorType: 'invalid_request_body',
      streamed: false,
    });
    return c.json(
      {
        error: {
          message: 'invalid request body',
          type: 'invalid_request_error',
          code: 'invalid_request_body',
          details: parsed.error.issues,
        },
      },
      400,
    );
  }
  let body = parsed.data;

  if (body.messages.length > MAX_MESSAGES) {
    logRequest({
      requestId,
      userId,
      apiKeyId: keyId,
      modelAlias: body.model,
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
      errorType: 'too_many_messages',
      streamed: body.stream === true,
    });
    return c.json(
      {
        error: {
          message: `too many messages, maximum is ${MAX_MESSAGES}`,
          type: 'invalid_request_error',
          code: 'too_many_messages',
        },
      },
      400,
    );
  }

  // Reject parameters that multiply upstream work without being reserved (see request-guards.ts).
  const multiplier = rejectMultiplierParams(body as unknown as Record<string, unknown>);
  if (!multiplier.ok) {
    logRequest({
      requestId,
      userId,
      apiKeyId: keyId,
      modelAlias: body.model,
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
      errorType: 'unsupported_parameter',
      streamed: body.stream === true,
    });
    return c.json(
      { error: { message: multiplier.message, type: 'invalid_request_error', code: multiplier.code } },
      400,
    );
  }
  body = unifyOutputCap(body as unknown as Record<string, unknown>) as unknown as typeof body;

  // Repair lenient client payloads (content: null, orphan tool pairs, ...) before dispatch.
  if (NORMALIZE_OPENAI) {
    body = normalizeRequest(body as unknown as Record<string, unknown>) as unknown as typeof body;
  }

  const wantsStream = body.stream === true;
  // Option A: read the client's value from the raw JSON so `packages/shared` stays
  // untouched. The adapter still forces include_usage upstream for billing.
  const streamOptions = rawBody?.stream_options;
  const clientWantsUsage =
    typeof streamOptions === 'object' &&
    streamOptions !== null &&
    (streamOptions as Record<string, unknown>).include_usage === true;
  const stickyPoolId = await resolveActivePoolId(body.model);
  const stickyKey = stickyPoolId
    ? buildPoolStickyKey({
        poolId: stickyPoolId,
        apiKeyId: keyId,
        sessionId: c.req.raw.headers.get('x-session-id'),
        ...stickyTextsFromOpenAiMessages(body.messages),
      })
    : undefined;
  const result = await startCompletion({
    auth: { requestId, userId, apiKeyId: keyId, app: appFromRequest(c.req.raw.headers) },
    publicModelId: body.model,
    body: body as unknown as Record<string, unknown>,
    promptTokens: estimateBodyTokensForReservation(body as unknown as Record<string, unknown>),
    wantsStream,
    signal: c.req.raw.signal,
    stickyKey,
    requiredCapabilities: detectOpenAiCapabilities(body as unknown as Record<string, unknown>),
    onPlan: (plan) => {
      if (plan.deprecationWarning) c.header('X-Morphic-Warning', plan.deprecationWarning);
    },
    onProviderAlert: (event) => {
      // Appendix B alerts only on provider 401/402/403/404; transport kinds are ignored.
      if (typeof event.upstreamStatus !== 'number') return;
      void alertProviderProblem({
        providerId: event.providerId,
        providerName: event.providerName,
        status: event.upstreamStatus,
        code: event.code,
        requestId: event.requestId,
      });
    },
  });

  if (result.kind === 'refusal') {
    switch (result.reason) {
      case 'model_not_found':
        return c.json(
          { error: { message: result.message, type: 'invalid_request_error', code: 'model_not_found' } },
          404,
        );
      case 'routing_unavailable':
        return c.json(
          { error: { message: 'routing unavailable', type: 'server_error', code: 'routing_unavailable' } },
          503,
        );
      case 'unsupported_capability':
        return c.json(
          {
            error: {
              message: result.message,
              type: 'invalid_request_error',
              code: 'unsupported_capability',
            },
          },
          400,
        );
      case 'prompt_too_long':
        return c.json(
          {
            error: {
              message: result.message,
              type: 'invalid_request_error',
              code: 'prompt_too_long',
            },
          },
          400,
        );
      case 'provider_not_configured':
        return c.json(
          {
            error: {
              message: 'provider credential not configured',
              type: 'server_error',
              code: 'provider_not_configured',
            },
          },
          503,
        );
      case 'provider_unavailable':
        c.header('Retry-After', String(retryAfterSeconds(result.retryAfterMs)));
        return c.json(
          { error: { message: TEMPORARILY_UNAVAILABLE, type: 'server_error', code: 'provider_unavailable' } },
          503,
        );
      case 'insufficient_credits':
      case 'in_flight_budget_exhausted':
        if (result.retryAfterSeconds != null) c.header('Retry-After', String(result.retryAfterSeconds));
        return c.json(
          {
            error: {
              message: result.message,
              type: 'insufficient_credits',
              code: result.reason,
            },
          },
          402,
        );
      default: {
        const exhaustiveReason: never = result.reason;
        return exhaustiveReason;
      }
    }
  }

  if (result.kind === 'failure') {
    if (result.retryAfterSeconds != null) {
      c.header('Retry-After', String(result.retryAfterSeconds));
    }
    return c.json(
      {
        error: {
          message: clientErrorMessage(result.norm),
          type: result.norm.type,
          code: result.norm.code,
        },
      },
      result.norm.httpStatus as ContentfulStatusCode,
    );
  }

  const upstream = result.upstream;
  c.header('X-Morphic-Served-Model', result.route.servedPublicModelId);

  // 3a. Streaming: sanitize each upstream chunk before forwarding, then settle accurately.
  if (wantsStream && upstream.body) {
    return streamSSE(c, async (stream) => {
      const reader = upstream.body!.getReader();
      const decoder = new TextDecoder();
      const finalizer = createOpenAiStreamFinalizer();
      // Two independent failure sources: the upstream reader and the client-facing
      // writer. They must not be conflated, or a disconnect becomes a free request.
      let clientGone = false;
      let upstreamBroke = false;
      const markClientGone = () => {
        clientGone = true;
      };
      if (c.req.raw.signal.aborted || stream.aborted) clientGone = true;
      stream.onAbort(markClientGone);

      // Heartbeats are idle-only: `touch()` on every upstream byte keeps them from
      // firing during an active stream, and `atLineBoundary` prevents injecting a
      // comment into a partially written `data:` line.
      let atLineBoundary = true;
      const heartbeat = startHeartbeat(
        () => {
          if (!clientGone) void stream.write(': keepalive\n\n');
        },
        heartbeatMs(),
        () => !finalizer.done && atLineBoundary,
      );

      const writeUpstream = async (text: string) => {
        if (clientGone || stream.aborted || c.req.raw.signal.aborted) {
          clientGone = true;
          return;
        }
        atLineBoundary = text.endsWith('\n');
        try {
          await stream.write(text);
        } catch {
          clientGone = true;
        }
        if (stream.aborted) clientGone = true;
        heartbeat.touch();
      };
      let readError: unknown = null;
      const writeStreamFailure = (refusal: CompletionRefusal | null) => {
        if (refusal) {
          return writeUpstream(
            finalizer.fail({ error: { message: refusal.message, type: 'insufficient_credits', code: refusal.reason } }),
          );
        }
        if (readError instanceof UpstreamIdleTimeoutError) {
          const message = idleTimeoutMessage(readError.idleMs);
          return writeUpstream(finalizer.fail({ error: { message, type: 'server_error', code: 'provider_timeout' } }));
        }
        return writeUpstream(finalizer.fail());
      };
      const billing: {
        usage: {
          prompt_tokens?: number;
          completion_tokens?: number;
          prompt_tokens_details?: { cached_tokens?: unknown };
        } | null;
        lastKnownCompletionTokens: number;
        completionText: string;
      } = { usage: null, lastKnownCompletionTokens: 0, completionText: '' };
      let validChunks = 0;
      let errorPayloadSeen = false;
      let reserveRefusal: CompletionRefusal | null = null;
      let normalEndingPending = false;
      let heldUsage: { chunk: Record<string, unknown>; usage: Record<string, unknown> } | null = null;
      const currentHeldUsage = () => heldUsage;

      const sanitizer = createSseSanitizer({
        publicModel: body.model,
        clientWantsUsage,
        deferUsage: clientWantsUsage,
        onDeferredUsage: (chunk) => {
          const u = chunk.usage;
          if (typeof u === 'object' && u !== null && !Array.isArray(u)) {
            heldUsage = {
              chunk: structuredClone(chunk),
              usage: structuredClone(u as Record<string, unknown>),
            };
          }
        },
        onChunk: (chunk) => {
          const j = chunk as {
            usage?: {
              prompt_tokens?: number;
              completion_tokens?: number;
              prompt_tokens_details?: { cached_tokens?: unknown };
            };
            choices?: { delta?: { content?: unknown } }[];
          };
          if (j.usage) billing.usage = j.usage;
          if (j.usage?.completion_tokens != null) {
            billing.lastKnownCompletionTokens = j.usage.completion_tokens;
          }
          billing.completionText += deltaText(j);
        },
        onDrop: (reason) => {
          if (reason === 'error_payload') errorPayloadSeen = true;
        },
      });

      const forward = async (text: string) => {
        if (!text) return;
        finalizer.push(text);
        // A forwarded payload that is not only `[DONE]` counts as a valid chunk.
        if (!errorPayloadSeen && hasForwardedData(text)) validChunks++;
        await writeUpstream(text);
      };

      try {
        // Ours, not the provider's: written directly so it is neither billed nor counted as upstream output.
        if (result.notice) {
          await writeUpstream(
            `data: ${JSON.stringify({
              id: `chatcmpl-${requestId}`,
              object: 'chat.completion.chunk',
              created: Math.floor(Date.now() / 1000),
              model: body.model,
              choices: [{ index: 0, delta: { role: 'assistant', content: `${result.notice}\n\n` }, finish_reason: null }],
            })}\n\n`,
          );
        }
        while (!clientGone) {
          // A disconnect can land between reads; do not wait for the next failing read.
          if (c.req.raw.signal.aborted || stream.aborted) {
            clientGone = true;
            break;
          }
          let read: ReadableStreamReadResult<Uint8Array>;
          try {
            read = await reader.read();
          } catch (error) {
            // An aborted upstream fetch is usually the client's abort racing through
            // AbortSignal.any; distinguish it from an upstream that actually broke.
            if (c.req.raw.signal.aborted || stream.aborted) clientGone = true;
            else {
              upstreamBroke = true;
              readError = error;
            }
            break;
          }
          if (read.done) break;
          const chunkText = decoder.decode(read.value, { stream: true });
          await forward(sanitizer.push(chunkText));
          if (clientGone) break;
          // An upstream error payload is terminal: stop reading and finish.
          if (errorPayloadSeen) break;
        }

        if (clientGone) {
          // Stop paying the upstream for tokens nobody will read.
          await reader.cancel().catch(() => {});
        } else {
          // Flush any bytes held back by the streaming decoder and the line buffer.
          const rest = decoder.decode();
          const tail = (rest ? sanitizer.push(rest) : '') + sanitizer.flush();
          await forward(tail);

          if (errorPayloadSeen) {
            // The sanitizer already wrote exactly one generic error chunk.
            const ending = finalizer.end();
            if (ending) await writeUpstream(ending);
          } else if (upstreamBroke || validChunks === 0) {
            // Sanitized error chunk, then [DONE]; never forward upstream text.
            reserveRefusal = await result.reserveRefusal();
            await writeStreamFailure(reserveRefusal);
          } else {
            // Hold the terminator until the final usage chunk (with charge) is emitted below.
            normalEndingPending = true;
          }
        }
      } catch {
        // Unexpected failure outside read/write (sanitizer/decoder): treat as upstream break.
        if (!clientGone) {
          upstreamBroke = true;
          // Sanitized error chunk, then [DONE]; never forward upstream text.
          if (!errorPayloadSeen) {
            reserveRefusal = await result.reserveRefusal();
            await writeStreamFailure(reserveRefusal);
          }
        }
      } finally {
        heartbeat.stop();
      }

      const promptT = billing.usage?.prompt_tokens ?? result.promptTokens;
      const cachedT = readCachedTokensFromUsage(billing.usage);
      // Upstream that ignores stream_options.include_usage: estimate from the text actually streamed.
      const completionT =
        billing.usage?.completion_tokens ??
        (billing.lastKnownCompletionTokens > 0
          ? billing.lastKnownCompletionTokens
          : estimatePromptTokens(billing.completionText));

      // D8: a disconnect after upstream headers is chargeable (`partial`, even with
      // zero output). An upstream break is chargeable only once tokens were delivered,
      // unless the operator opted into refunding those breaks.
      let status: 'success' | 'error' | 'partial';
      let streamErrorType: string | null = null;
      if (clientGone) {
        status = 'partial';
        streamErrorType = 'client_disconnected';
      } else if (reserveRefusal) {
        status = 'error';
        streamErrorType = reserveRefusal.reason;
      } else if (errorPayloadSeen) {
        status = 'error';
        streamErrorType = 'invalid_upstream_response';
      } else if (upstreamBroke) {
        const chargePartial = completionT > 0 && process.env.PARTIAL_BILLING_UPSTREAM_BREAK !== 'refund';
        status = chargePartial ? 'partial' : 'error';
        streamErrorType = readError instanceof UpstreamIdleTimeoutError ? 'stream_idle_timeout' : 'stream_disconnected';
      } else if (validChunks === 0) {
        status = 'error';
        streamErrorType = 'invalid_upstream_response';
      } else {
        status = 'success';
      }

      const idleMs = readError instanceof UpstreamIdleTimeoutError ? readError.idleMs : undefined;
      let breakReason: StreamBreakReason | null = null;
      if (clientGone || reserveRefusal) breakReason = null;
      else if (errorPayloadSeen) breakReason = 'error_payload';
      else if (upstreamBroke) breakReason = idleMs === undefined ? 'disconnected' : 'idle_timeout';
      else if (validChunks === 0) breakReason = 'empty_stream';
      if (breakReason) {
        warnStreamBroke({
          requestId,
          model: body.model,
          provider: result.route.providerName,
          reason: breakReason,
          idleMs,
          outputTokens: completionT,
        });
      }

      if (normalEndingPending) {
        const deferredUsage = currentHeldUsage();
        if (status === 'success' && clientWantsUsage && deferredUsage) {
          const chargeCredits = await result.estimateCharge({
            promptTokens: promptT,
            completionTokens: completionT,
            cachedTokens: cachedT,
            status: 'success',
          });
          const usageChunk = {
            ...deferredUsage.chunk,
            choices: [],
            usage: { ...deferredUsage.usage, charge_credits: chargeCredits },
          };
          await writeUpstream(`data: ${JSON.stringify(usageChunk)}\n\n`);
        }
        const ending = finalizer.end();
        if (ending) await writeUpstream(ending);
        // A client disconnect can land while awaiting reservationP in estimateCharge (speculative streams).
        if (status === 'success' && (clientGone || c.req.raw.signal.aborted || stream.aborted)) {
          clientGone = true;
          status = 'partial';
          streamErrorType = 'client_disconnected';
        }
      }

      finalizeLater(result.finalize({
        promptTokens: promptT,
        cachedTokens: cachedT,
        completionTokens: completionT,
        latencyMs: Date.now() - startedAt,
        status,
        errorType: streamErrorType,
        streamed: true,
        recordUpstreamCost: status === 'error' && completionT > 0,
      }));
    });
  }

  // 3b. Non-streaming: the shared loop already read and validated/sanitized the body,
  // so the served route made it through `invalid_body` failover before we got here.
  const sanitized = result.sanitized;
  if (!sanitized) {
    // Defensive: a non-stream success must always carry a sanitized body.
    finalizeLater(result.finalize({
      promptTokens: result.promptTokens,
      completionTokens: 0,
      latencyMs: Date.now() - startedAt,
      status: 'error',
      errorType: 'invalid_upstream_response',
      streamed: false,
    }));
    return c.json(
      { error: { message: TEMPORARILY_UNAVAILABLE, type: 'server_error', code: 'provider_error' } },
      503,
    );
  }

  const rawUsage = (sanitized.json as {
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      prompt_tokens_details?: { cached_tokens?: unknown };
    } | null;
  }).usage;
  const promptT = rawUsage?.prompt_tokens ?? result.promptTokens;
  const completionT = rawUsage?.completion_tokens ?? 0;
  const cachedT = readCachedTokensFromUsage(rawUsage);
  const chargeCredits = await result.estimateCharge({
    promptTokens: promptT,
    completionTokens: completionT,
    cachedTokens: cachedT,
    status: 'success',
  });
  if (rawUsage && typeof rawUsage === 'object' && !Array.isArray(rawUsage)) {
    (rawUsage as Record<string, unknown>).charge_credits = chargeCredits;
  } else {
    sanitized.json.usage = {
      prompt_tokens: promptT,
      completion_tokens: completionT,
      total_tokens: promptT + completionT,
      charge_credits: chargeCredits,
    };
  }
  finalizeLater(result.finalize({
    promptTokens: promptT,
    cachedTokens: cachedT,
    completionTokens: completionT,
    latencyMs: Date.now() - startedAt,
    status: 'success',
    streamed: false,
  }));

  // Added after the usage above was read, so the notice is never billed.
  const answer = (sanitized.json as { choices?: { message?: { content?: unknown } }[] }).choices?.[0]?.message;
  if (result.notice && answer && (typeof answer.content === 'string' || answer.content == null)) {
    answer.content = answer.content ? `${result.notice}\n\n${answer.content}` : result.notice;
  }
  const responseBody = JSON.stringify(sanitized.json);
  c.header('X-Morphic-Charge', String(chargeCredits));

  return c.body(responseBody, upstream.status as ContentfulStatusCode, { 'content-type': 'application/json' });
}

/** True when sanitized SSE text contains a data payload other than `[DONE]`. */
export function hasForwardedData(text: string): boolean {
  return text.split('\n').some((line) => {
    const trimmed = line.trim();
    return trimmed.startsWith('data: ') && trimmed !== 'data: [DONE]';
  });
}

/**
 * Text of one streamed chat chunk (all choices), for token estimation when usage
 * is missing. Reasoning models bill output tokens for `reasoning_content`
 * (DeepSeek/ZenMux) or `reasoning`, so count those too.
 */
export function deltaText(chunk: {
  choices?: { delta?: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown } }[];
}): string {
  let out = '';
  for (const ch of chunk.choices ?? []) {
    const delta = ch.delta;
    if (typeof delta?.content === 'string') out += delta.content;
    if (typeof delta?.reasoning_content === 'string') out += delta.reasoning_content;
    if (typeof delta?.reasoning === 'string') out += delta.reasoning;
  }
  return out;
}
