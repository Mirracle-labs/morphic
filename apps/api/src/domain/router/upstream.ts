import { resolveUpstreamTotalTimeoutMs } from '../../lib/infra/redis-store';
import { clampOutputCap, stripMultiplierParams } from '../request-guards';
import { resolveUpstreamTtfbTimeoutMs, type ResolvedRoute } from './route';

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
