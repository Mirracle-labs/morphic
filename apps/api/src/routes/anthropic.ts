import { Hono } from 'hono';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { streamSSE } from 'hono/streaming';
import { estimatePromptTokens, estimatePromptTokensForReservation } from '@morphic/shared/credits';
import {
  anthropicError,
  anthropicCountTokensRequestSchema,
  anthropicMessagesRequestSchema,
  type AnthropicCountTokensRequest,
  type AnthropicErrorType,
  type AnthropicMessageResponse,
  type AnthropicMessagesRequest,
} from '@morphic/shared/anthropic';
import { apiKeyAuth, createIpRateLimit, gatewayGuards } from '../middleware/auth';
import { formatBodyLimit } from '../middleware/body-limit';
import { appFromRequest } from '../lib/app-attribution';
import {
  buildPromptText,
  finalizeLater,
  retryAfterSeconds,
  startCompletion,
  type CompletionFailure,
  type CompletionRefusal,
} from '../domain/completion';
import { resolveActivePoolId, UpstreamIdleTimeoutError } from '../domain/router';
import { idleTimeoutMessage, warnStreamBroke, type StreamBreakReason } from '../domain/stream-break';
import { clientErrorMessage, IMAGE_UNSUPPORTED, TEMPORARILY_UNAVAILABLE } from '../domain/client-messages';
import { translateAnthropicRequest } from '../domain/anthropic/request';
import { translateAnthropicResponse } from '../domain/anthropic/response';
import { createAnthropicStreamTranslator } from '../domain/anthropic/stream';
import {
  rememberReasoningFromCompletion,
  rememberReasoningFromStream,
} from '../domain/anthropic/reasoning-echo';
import { detectAnthropicCapabilities } from '../domain/provider-capabilities';
import { heartbeatMs, startHeartbeat } from '../domain/stream-finalize';
import { alertProviderProblem } from '../lib/alert';
import { readCachedTokensFromUsage, readPromptTokensFromUsage } from '../domain/openai-usage';
import { buildPoolStickyKey, stickyTextsFromAnthropicRequest } from '../domain/pool-state';

/**
 * Anthropic Messages edge. Translation-first: every candidate is an OpenAI-
 * compatible provider, so this route only translates and reuses the shared
 * completion/billing path.
 */

const MAX_BODY_BYTES = (() => {
  const value = Number(process.env.ANTHROPIC_MAX_BODY_BYTES ?? 33_554_432);
  return Number.isFinite(value) && value > 0 ? value : 33_554_432;
})();
const MAX_MESSAGES = (() => {
  const value = Number(process.env.MAX_MESSAGES ?? 2000);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 2000;
})();
const defaultModel = () => process.env.ANTHROPIC_DEFAULT_MODEL?.trim();
const totalTimeoutMs = () => {
  const value = Number(process.env.ANTHROPIC_TOTAL_TIMEOUT_MS ?? 180_000);
  return Number.isFinite(value) && value > 0 ? value : 180_000;
};
const ttfbTimeoutMs = () => {
  const value = Number(process.env.ANTHROPIC_TTFB_TIMEOUT_MS ?? 30_000);
  return Number.isFinite(value) && value > 0 ? value : 30_000;
};

if (process.env.ANTHROPIC_ENABLED === 'true' && !defaultModel()) {
  console.warn('[anthropic] ANTHROPIC_DEFAULT_MODEL is unset; /v1/messages will return 503');
}

const anthropic = new Hono();

// Size cap first, before auth or JSON parsing touch the body.
anthropic.use(
  '/messages/*',
  bodyLimit({
    maxSize: MAX_BODY_BYTES,
    onError: (c) =>
      c.json(
        anthropicError('invalid_request_error', `payload too large, maximum allowed size is ${formatBodyLimit(MAX_BODY_BYTES)}`),
        413,
      ),
  }),
);

anthropic.use(
  '/messages/*',
  createIpRateLimit({ errorFormat: 'anthropic' }),
  apiKeyAuth({ allowXApiKey: true, errorFormat: 'anthropic' }),
  gatewayGuards({ rpm: 120, concurrency: 5, errorFormat: 'anthropic' }),
);

function fail(c: Context, status: ContentfulStatusCode, type: AnthropicErrorType, message: string) {
  return c.json(anthropicError(type, message), status);
}

function refusalStatus(
  reason:
    | 'model_not_found'
    | 'routing_unavailable'
    | 'provider_not_configured'
    | 'provider_unavailable'
    | 'unsupported_capability'
    | 'prompt_too_long'
    | 'insufficient_credits'
    | 'in_flight_budget_exhausted',
) {
  switch (reason) {
    case 'model_not_found':
      return { status: 404 as const, type: 'not_found_error' as const, message: 'model not found' };
    case 'unsupported_capability':
      return {
        status: 400 as const,
        type: 'invalid_request_error' as const,
        message: 'unsupported capability',
      };
    case 'prompt_too_long':
      return {
        status: 400 as const,
        type: 'invalid_request_error' as const,
        message: 'prompt is too long for this pool',
      };
    case 'provider_unavailable':
      return { status: 503 as const, type: 'api_error' as const, message: TEMPORARILY_UNAVAILABLE };
    case 'insufficient_credits':
    case 'in_flight_budget_exhausted':
      return { status: 402 as const, type: 'invalid_request_error' as const, message: 'insufficient credits' };
    case 'routing_unavailable':
    case 'provider_not_configured':
      return { status: 503 as const, type: 'api_error' as const, message: 'provider not configured' };
    default:
      return { status: 402 as const, type: 'invalid_request_error' as const, message: 'insufficient credits' };
  }
}

/** Upstream/provider details stay internal; only the protocol-level class is exposed. */
function failureStatus(failure: CompletionFailure) {
  if (failure.norm.code === 'unsupported_capability') {
    return { status: 400 as const, type: 'invalid_request_error' as const, message: IMAGE_UNSUPPORTED };
  }
  const upstream = failure.upstreamStatus;
  if (upstream === 400 || upstream === 422) {
    return { status: 400 as const, type: 'invalid_request_error' as const, message: 'invalid request' };
  }
  if (upstream === 401) {
    return { status: 401 as const, type: 'authentication_error' as const, message: 'authentication failed' };
  }
  if (upstream === 429) {
    return { status: 429 as const, type: 'rate_limit_error' as const, message: 'rate limit exceeded' };
  }
  if (upstream === 503 || upstream === 529) {
    return { status: 529 as const, type: 'overloaded_error' as const, message: TEMPORARILY_UNAVAILABLE };
  }
  return { status: 500 as const, type: 'api_error' as const, message: clientErrorMessage(failure.norm) };
}

/** Claude aliases all land on one configured public model; unknown Claude ids included. */
function resolveRequestedModel(requested: string): { ok: true; model: string } | { ok: false } {
  const wanted = requested.trim();
  const isClaude = /^claude/i.test(wanted) || /sonnet/i.test(wanted);
  if (!isClaude) return { ok: true, model: wanted };
  const configured = defaultModel();
  if (!configured) return { ok: false };
  return { ok: true, model: configured };
}

async function readJson(c: Context): Promise<unknown | null> {
  try {
    return await c.req.json();
  } catch {
    return null;
  }
}

anthropic.post('/messages/count_tokens', async (c) => {
  const raw = await readJson(c);
  if (raw === null) return fail(c, 400, 'invalid_request_error', 'invalid json body');
  const parsed = anthropicCountTokensRequestSchema.safeParse(raw);
  if (!parsed.success) return fail(c, 400, 'invalid_request_error', 'invalid request body');
  const request = parsed.data as AnthropicCountTokensRequest;
  if (request.messages.length > MAX_MESSAGES) {
    return fail(c, 400, 'invalid_request_error', `too many messages, maximum is ${MAX_MESSAGES}`);
  }
  try {
    const body = translateAnthropicRequest(request);
    return c.json({ input_tokens: estimatePromptTokens(buildPromptText(body)) });
  } catch (error) {
    console.error('[anthropic] count_tokens failed', { name: (error as Error)?.name ?? 'unknown' });
    return fail(c, 500, 'api_error', 'unable to count tokens');
  }
});

anthropic.post('/messages', async (c) => {
  const startedAt = Date.now();
  const requestId = c.get('requestId');
  const { keyId, userId } = c.get('apiKey');

  const raw = await readJson(c);
  if (raw === null) return fail(c, 400, 'invalid_request_error', 'invalid json body');
  const parsed = anthropicMessagesRequestSchema.safeParse(raw);
  if (!parsed.success) return fail(c, 400, 'invalid_request_error', 'invalid request body');
  const request = parsed.data as AnthropicMessagesRequest;

  if (request.messages.length > MAX_MESSAGES) {
    return fail(c, 400, 'invalid_request_error', `too many messages, maximum is ${MAX_MESSAGES}`);
  }

  const resolved = resolveRequestedModel(request.model);
  if (!resolved.ok) return fail(c, 503, 'api_error', 'provider not configured');

  const wantsStream = request.stream === true;
  const translatedForTokens = translateAnthropicRequest(request);
  const planPromptTokens = estimatePromptTokensForReservation(buildPromptText(translatedForTokens));

  try {
    const stickyPoolId = await resolveActivePoolId(resolved.model);
    const stickyKey = stickyPoolId
      ? buildPoolStickyKey({
          poolId: stickyPoolId,
          apiKeyId: keyId,
          sessionId: c.req.raw.headers.get('x-session-id'),
          ...stickyTextsFromAnthropicRequest(request),
        })
      : undefined;
    const result = await startCompletion({
      auth: { requestId, userId, apiKeyId: keyId, app: appFromRequest(c.req.raw.headers) },
      publicModelId: resolved.model,
      promptTokens: planPromptTokens,
      requestedMaxTokens: request.max_tokens,
      wantsStream,
      signal: c.req.raw.signal,
      stickyKey,
      totalTimeoutMs: totalTimeoutMs(),
      ttfbTimeoutMs: ttfbTimeoutMs(),
      requiredCapabilities: detectAnthropicCapabilities(request),
      prepareBody: (route, reservedOutputCap) => {
        const cap = route.maxOutputTokens;
        const maxTokens = Math.min(
          route.contextLength,
          cap != null && cap > 0 ? cap : Infinity,
          reservedOutputCap ?? Infinity,
        );
        return translateAnthropicRequest(request, {
          maxTokens,
          // Only the served entry decides these two behaviours; the mapping
          // itself stays identical for every other provider.
          reasoningEcho: route.reasoningEchoRequired,
          toolChoiceRequiredSupported: route.supportsRequiredToolChoice,
        });
      },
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
      // A 2xx that cannot become an Anthropic message is an `invalid_body` attempt
      // (countable and failable-over), not a billed success.
      validateNonStreamBody: (json) => {
        if (!Array.isArray(json.choices) || json.choices.length === 0) {
          throw new Error('upstream completion has no choices');
        }
      },
    });

    if (result.kind === 'refusal') {
      // Mirror v1: an all-circuits-open refusal is retryable and carries Retry-After.
      if (result.reason === 'provider_unavailable') {
        c.header('Retry-After', String(retryAfterSeconds(result.retryAfterMs)));
      }
      if (result.reason === 'in_flight_budget_exhausted') {
        c.header('Retry-After', String(result.retryAfterSeconds ?? 5));
      }
      // The capability message is safe (it names only what the request asked
      // for, never a provider), and is more useful than the generic mapping.
      const mapped = refusalStatus(result.reason);
      return fail(
        c,
        mapped.status as ContentfulStatusCode,
        mapped.type,
        result.reason === 'unsupported_capability' ||
          result.reason === 'prompt_too_long' ||
          result.reason === 'insufficient_credits' ||
          result.reason === 'in_flight_budget_exhausted'
          ? result.message
          : mapped.message,
      );
    }
    if (result.kind === 'failure') {
      if (result.retryAfterSeconds != null) {
        c.header('Retry-After', String(result.retryAfterSeconds));
      }
      const mapped = failureStatus(result);
      return fail(c, mapped.status as ContentfulStatusCode, mapped.type, mapped.message);
    }

    c.header('X-Morphic-Served-Model', result.route.servedPublicModelId);

    if (wantsStream && result.upstream.body) {
      const translator = createAnthropicStreamTranslator({
        model: request.model,
        inputTokens: result.promptTokens,
      });
      return streamSSE(c, async (stream) => {
        const reader = result.upstream.body!.getReader();
        const decoder = new TextDecoder();
        let atLineBoundary = true;
        // Two independent failure sources (Pooling 0.5, wired here in Protocol Phase 3):
        // the client-facing writer and the upstream reader. A disconnect after headers
        // is chargeable (`partial`); an upstream break follows D8's env flag.
        let clientGone = false;
        let upstreamBroke = false;
        let upstreamErrorPayload = false;
        let reserveRefusal: CompletionRefusal | null = null;
        if (c.req.raw.signal.aborted || stream.aborted) clientGone = true;
        stream.onAbort(() => {
          clientGone = true;
        });
        const heartbeat = startHeartbeat(
          () => {
            if (!clientGone) void stream.write(': ping\n\n');
          },
          heartbeatMs(),
          () => !translator.done && atLineBoundary && !clientGone,
        );
        const write = async (text: string) => {
          if (!text || clientGone) return;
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
          if (refusal) return write(translator.fail('invalid_request_error', refusal.message));
          if (readError instanceof UpstreamIdleTimeoutError) {
            return write(translator.fail('api_error', idleTimeoutMessage(readError.idleMs)));
          }
          return write(translator.fail());
        };
        const streamCounts = () => {
          const usage = translator.state.usage;
          return {
            completionTokens:
              usage?.completion_tokens ??
              estimatePromptTokens(translator.state.outputText + translator.state.reasoning),
            promptTokens: readPromptTokensFromUsage(usage) ?? result.promptTokens,
            cachedTokens: readCachedTokensFromUsage(usage),
          };
        };

        try {
          await write(translator.start());
          if (result.notice) await write(translator.notice(`${result.notice}\n\n`));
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
            const output = translator.push(decoder.decode(read.value, { stream: true }));
            if (translator.state.failed) {
              upstreamErrorPayload = true;
              break;
            }
            await write(output);
          }

          if (clientGone) {
            // Stop paying the upstream for tokens nobody will read; still settle afterwards.
            await reader.cancel().catch(() => {});
          } else if (upstreamBroke) {
            // A socket that died mid-stream never reaches a valid message_stop.
            reserveRefusal = await result.reserveRefusal();
            await writeStreamFailure(reserveRefusal);
          } else if (upstreamErrorPayload) {
            // Sanitized Anthropic error event; never forward upstream text or [DONE].
            await write(translator.fail());
          } else {
            const rest = decoder.decode();
            if (rest) {
              const output = translator.push(rest);
              upstreamErrorPayload = translator.state.failed;
              if (!upstreamErrorPayload) await write(output);
            }
            if (upstreamErrorPayload) {
              await write(translator.fail());
            } else {
              await write(translator.flush());
              const counts = streamCounts();
              const chargeCredits = await result.estimateCharge({
                promptTokens: counts.promptTokens,
                completionTokens: counts.completionTokens,
                cachedTokens: counts.cachedTokens,
                status: 'success',
              });
              const estimated = estimatePromptTokens(
                translator.state.outputText + translator.state.reasoning,
              );
              await write(translator.finish(estimated, chargeCredits));
            }
          }
        } catch {
          // Unexpected failure outside read/write (translator/decoder): upstream break.
          if (!clientGone && !translator.done) {
            upstreamBroke = true;
            // Sanitized error event; never forward upstream text or [DONE].
            reserveRefusal = await result.reserveRefusal();
            await writeStreamFailure(reserveRefusal);
          }
        } finally {
          heartbeat.stop();
        }

        // Cache reasoning only for a complete turn: a broken stream may have
        // partial tool calls that the client will never send back.
        if (!clientGone && !upstreamBroke && !upstreamErrorPayload) {
          rememberReasoningFromStream(translator.state);
        }

        const { completionTokens, promptTokens, cachedTokens } = streamCounts();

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
        } else if (upstreamErrorPayload) {
          status = 'error';
          streamErrorType = 'invalid_upstream_response';
        } else if (upstreamBroke) {
          const chargePartial =
            completionTokens > 0 && process.env.PARTIAL_BILLING_UPSTREAM_BREAK !== 'refund';
          status = chargePartial ? 'partial' : 'error';
          streamErrorType = readError instanceof UpstreamIdleTimeoutError ? 'stream_idle_timeout' : 'stream_disconnected';
        } else {
          status = 'success';
        }

        const idleMs = readError instanceof UpstreamIdleTimeoutError ? readError.idleMs : undefined;
        let breakReason: StreamBreakReason | null = null;
        if (clientGone || reserveRefusal) breakReason = null;
        else if (upstreamErrorPayload) breakReason = 'error_payload';
        else if (upstreamBroke) breakReason = idleMs === undefined ? 'disconnected' : 'idle_timeout';
        if (breakReason) {
          warnStreamBroke({
            requestId,
            model: resolved.model,
            provider: result.route.providerName,
            reason: breakReason,
            idleMs,
            outputTokens: completionTokens,
          });
        }

        finalizeLater(result.finalize({
          promptTokens,
          cachedTokens,
          completionTokens,
          latencyMs: Date.now() - startedAt,
          status,
          errorType: streamErrorType,
          streamed: true,
          recordUpstreamCost: status === 'error' && completionTokens > 0,
        }));
      });
    }

    // Non-stream: the shared loop already read, validated and sanitized the body.
    const upstream = result.sanitized?.json;
    if (!upstream) {
      finalizeLater(result.finalize({
        promptTokens: result.promptTokens,
        completionTokens: 0,
        latencyMs: Date.now() - startedAt,
        status: 'error',
        errorType: 'invalid_upstream_response',
        streamed: false,
      }));
      return fail(c, 500, 'api_error', 'upstream provider error');
    }

    let message: AnthropicMessageResponse;
    try {
      message = translateAnthropicResponse(upstream, {
        model: request.model,
        fallbackInputTokens: result.promptTokens,
      });
      // Remember reasoning for the next tool turn; it is only re-injected when
      // the next served entry has `reasoning_echo_required=true`.
      rememberReasoningFromCompletion(upstream);
      if (result.notice) {
        const first = message.content[0];
        if (first?.type === 'text') first.text = `${result.notice}\n\n${first.text}`;
        else message.content.unshift({ type: 'text', text: result.notice });
      }
    } catch {
      finalizeLater(result.finalize({
        promptTokens: result.promptTokens,
        completionTokens: 0,
        latencyMs: Date.now() - startedAt,
        status: 'error',
        errorType: 'invalid_upstream_response',
        streamed: false,
      }));
      return fail(c, 500, 'api_error', 'upstream provider error');
    }

    const rawUsage = (upstream as { usage?: unknown }).usage;
    const promptTokens = readPromptTokensFromUsage(rawUsage) ?? result.promptTokens;
    const cachedTokens = readCachedTokensFromUsage(rawUsage);
    const completionTokens = message.usage.output_tokens;
    const chargeCredits = await result.estimateCharge({
      promptTokens,
      completionTokens,
      cachedTokens,
      status: 'success',
    });
    message.usage.charge_credits = chargeCredits;
    finalizeLater(result.finalize({
      promptTokens,
      cachedTokens,
      completionTokens,
      latencyMs: Date.now() - startedAt,
      status: 'success',
      streamed: false,
    }));
    c.header('X-Morphic-Charge', String(chargeCredits));
    return c.json(message);
  } catch (error) {
    console.error('[anthropic] request failed', { requestId, name: (error as Error)?.name ?? 'unknown' });
    return fail(c, 500, 'api_error', 'internal error');
  }
});

export { anthropic };
