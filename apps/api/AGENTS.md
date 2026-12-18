# apps/api: gateway contract

How the gateway behaves today, for anyone changing the protocol, routing or streaming. The code is the source of truth: if this file disagrees with it, say so and fix the file.

## Where things are

Paths are under `apps/api/src/`.

| File | Job |
|---|---|
| `app.ts` | CORS, request id, error handler, route mounts |
| `routes/v1.ts`, `handlers/v1.ts` | `/v1/models`, `/v1/models/:id`, `/v1/chat/completions`, SSE forwarding, stream settlement status |
| `routes/anthropic.ts`, `domain/anthropic/` | `/v1/messages`, `/v1/messages/count_tokens`, translation to and from the OpenAI shape |
| `responses/`, `app.ts` | `/v1/responses`, translated and sent to chat completions in-process |
| `domain/completion.ts` | Route plan, reserve, failover, settle, log. Shared by all three endpoints |
| `domain/router.ts`, `domain/router/` | `router.ts` only re-exports. `router/snapshot.ts` routing snapshot and credential cache, `router/candidates.ts` candidate building and ordering, `router/key-cooldown.ts` per-key cooldown, `router/plan.ts` route plans, `router/upstream.ts` upstream call, timeouts, error classes, `router/route.ts` `ResolvedRoute` |
| `domain/circuit-breaker.ts`, `domain/provider-capabilities.ts` | Circuits per provider and model; capability filtering |
| `domain/images.ts` | Serving images on a model that cannot read them |
| `domain/client-messages.ts` | The sentences clients read when a provider request fails |
| `domain/stream-break.ts` | Idle-timeout message and the broken-stream server log |
| `domain/normalize.ts` | Message cleanup, used by the chat handler and the Anthropic translator |
| `domain/openai-usage.ts` | Safe reads of OpenAI usage fields (`prompt_tokens_details.cached_tokens` non-negative integer else 0) |
| `domain/pool-state.ts` | Phase 4 Redis/memory share-count buckets and sticky model state (fail-open, bounded memory, test seam) |
| `lib/sse-sanitize.ts` | Removes provider identity from upstream responses |
| `middleware/auth.ts` | API keys, rate limit, concurrency |

What clients see (errors, statuses, warnings) is also documented in `docs/api/API_DOCUMENTATION.md`; change both together.

`/v1/messages` is mounted only when `ANTHROPIC_ENABLED=true`, and `/v1/responses` only when `RESPONSES_API_ENABLED=true`.

## Rules that must hold

- Every provider is called in the OpenAI shape. There is no native Anthropic upstream; a pool entry with `api_format` other than `openai` is skipped.
- Fallback means another provider for the same public model, never another model — except a pool-slug request, which may fail over to another member model of the same pool before the first byte.
- Failover happens only before the first byte reaches the client.
- A request needs a credit reservation. For a user whose last reservation succeeded, a model-id request starts dispatch while the reservation runs and is aborted if refused (`domain/completion.ts`, `SPECULATIVE_DISPATCH`). Pool-slug requests never speculate and always wait for the reservation first. Every path settles.
- Successful completions set `X-Morphic-Served-Model` to the served public model id (the member model for a pool request) before the body starts; `responses/handler.ts` and CORS expose it.
- Pool-slug output cap: the reserved output cap (same inputs as the reservation, falling back to the largest member context when the client sent none) is set on the body sent to every pool attempt, even if the client sent no cap; per-entry `maxOutputTokens` still clamps lower. Anthropic `prepareBody` clamps to `min(route.contextLength, route.maxOutputTokens ?? Infinity, reservedOutputCap)`.
- Pool refusal codes: a prompt longer than every eligible member's context is `400 invalid_request_error` with code `prompt_too_long`; a pool with zero eligible candidates is the existing `candidateCount === 0` path (`503 provider_not_configured`, no `Retry-After`); all circuits open stays `503 provider_unavailable` with `Retry-After`. Anthropic maps the 400 to `invalid_request_error` and passes the clear message through.
- Cached input billing (Phase 3): provider usage `prompt_tokens_details.cached_tokens` is read as a non-negative integer (otherwise 0) on OpenAI stream/non-stream (also covers `/v1/responses`) and Anthropic stream/non-stream. `settle` clamps cached to `0..promptTokens`, stores `usage_records.cached_tokens`, and bills the uncached remainder at the input rate plus cached tokens at `cachedInputCreditsPer1m` (null means input rate). If cached is 0, the rate is null, or cached rate equals input rate, one `tokensToCredits(promptTokens, inputRate)` ceiling is used so the charge is exactly the pre-cached result. Upstream cost uses the same shared math with the resolved cached upstream cost; pass pricing counts cached as input; reservation still assumes no cache (safe). On the Anthropic wire, `input_tokens = max(0, prompt − cached)` and `cache_read_input_tokens = cached` when > 0 (streaming reports `cache_read_input_tokens` on final `message_delta`); billing uses the OpenAI prompt/cached totals, never the already-netted `input_tokens`. `/v1/responses` maps chat cached tokens into `input_tokens_details.cached_tokens`.
- Response charge reporting (Phase 5): every successful response reports credits charged equal to `usage_records.credits_consumed`. `packages/shared/src/credits.ts#computeSettledCharge` is the one pure calculation (`0` when `unlimitedPass` or `status === 'error'`, else `min(actualUsageCredits(prompt, completion, pricing, clampCachedTokens(prompt, cached)), estimatedCredits)`); `settle` calls it with `Reservation.unlimitedPass` (set by `pickSource`, never re-derived from `sourceType` because token packs are also entitlements). `CompletionSuccess.estimateCharge` awaits the speculative reservation (`null`/refused → 0) and calls the shared function with the exact served-route pricing `finalize` uses; handlers must use only it. Finalize stays deferred via `finalizeLater` (never awaited before responding). Non-stream: chat body `usage.charge_credits` (+ synthetic usage with the same prompt/completion/total counts `finalize` gets when upstream omits usage), Anthropic `usage.charge_credits`, Responses `usage.charge_credits` via `mapUsage`; plus header `X-Morphic-Charge: <credits>` (non-stream only), passed through `/v1/responses` and exposed by CORS. Stream: header omitted; OpenAI sanitizer withholds non-null usage chunks and `[DONE]` (`deferUsage`), handler awaits `estimateCharge` after normal upstream completion and emits the usage chunk with `usage.charge_credits` before `[DONE]` (no usage chunk when client did not ask usage; broken/refunded streams drop held usage); Anthropic computes counts before `translator.finish(...)` and passes charge into final `message_delta.usage`; Responses stream uses the internal chat `include_usage` chunk via `StreamConverter` → `mapUsage` in terminal response usage. Unit is credits, not Rupiah.
- Pool no-loss rules (Phase 2/3): a pool candidate is never routed when its effective upstream cost (input, output or cached input) is unknown or above the pool price × (1 − `margin_floor_bps`/10000) (or the pool price when floor off). A pool-entry input/output override applies only when both cost columns are set; exactly one set is unknown. Cached cost follows that override: complete entry override uses its cached column (null → entry input); without a complete override, model cached cost (null → model input). An entry cached column on an incomplete override is ignored only when the model has input, output and cached costs; otherwise the candidate cached cost is unknown and excluded. The cached pool limit is pool `cached_input_credits_per_1m` or pool input price when null, with the same floor rule. Members whose context is below the estimated prompt/reservation tokens are dropped. Exclusions log `[metrics] pool_member_excluded` once per plan, never in `failover_reasons`.
- Admin rate rescale: `updateIdrPerUsd` and `previewIdrPerUsd` rescale model `provider_cost_cached_input_per_1m` and pool-entry `cost_cached_input_per_1m` with the other stored provider cost columns.
- Pool member order is two levels: primary (`pool_weight > 0`, weighted-shuffled) before overflow (`weight <= 0`); inside each level vision-capable models come first on vision requests, then candidates round-robin across models, each model keeping `orderCandidates` order. Pool requests use the pool's `max_attempts`.
- Pool share cap (Phase 4): served `success`/`partial` pool requests increment 5-minute bucket counters (`pool-share:<poolId>:<modelId>:<bucketStart>` and `pool-share:<poolId>:total:<bucketStart>`, epoch-ms bucket starts, TTL `share_window_minutes` + 300s) fire-and-forget in `finalize` via `domain/pool-state.ts`. At plan time, only pools with at least one member `pool_max_share_bps` read `ceil(share_window_minutes / 5)` buckets (pool total + each active member) with one `MGET`; a member is over cap only when pool total ≥ `share_min_sample` and `member count × 10000 > pool total × pool_max_share_bps`. Over-cap members move to overflow (kept in ordering, never excluded); no-loss rules decide exclusion, the cap only orders. Redis calls fail open (error = no data, never a failed request) with the shared client command timeout; without Redis bounded in-memory maps (50,000 share and 50,000 sticky entries, oldest evicted) are used. The admin `/admin/pools` actual share is the selected report period's usage rows, so it is not identical to the router's short Redis/memory window (success/partial only, bucket-aligned, fail-open, fire-and-forget).
- Sticky pool routing (Phase 4): callers (`handlers/v1.ts`, `routes/anthropic.ts`) build `stickyKey` and pass it through `startCompletion` → `createRoutePlan`. With `X-Session-Id` present: `sticky:<poolId>:<apiKeyId>:s:<sha256(sessionId)>`; otherwise `sticky:<poolId>:<apiKeyId>:p:<sha256(systemText + "\0" + firstUserText)>` using text content/text parts only (no images/base64), each system/user text truncated to 4,096 UTF-16 code units before hashing. Key inputs are never logged. Successful/partial serves write the served member model id with TTL `sticky_ttl_seconds` (0 disables); failover rewrites it to the member actually served. If the sticky model is eligible and not over its share cap, its group goes first within its level and capability class (vision ordering stays intact); no-loss exclusion or over-cap can never be overridden. `x-session-id` is forwarded by `/v1/responses` and allowed by CORS.
- Pool billing: reserve/settle use `modelAgnosticOnly` — model-bound unlimited passes and entitlements are skipped, only model-agnostic packs then balance can fund them; the reservation row's `model_id` is null. Settlement writes the served member model id, provider id and pool id to `usage_records`. Pool prices come from the pool; member prices stay pinned for direct model ids.
- Pool images: a vision candidate whose model has no `image_token_allowance` is text-only for that request (images stripped with the usual note). The reservation adds image count × the largest allowance among eligible vision candidates. When none has an allowance, zero image tokens are added.
- Anthropic broken-stream completion estimates count reasoning text as well as output text when no final usage arrived. On refunded stream breaks or post-200 invalid bodies with known usage, `settle` records `upstream_cost_credits` on an `error` row only with an explicit `recordUpstreamCost` flag (never for pre-200 failures); charge stays 0.
- `/v1/models` and `/v1/models/:id` list routable models and active pools (`type: "model" | "pool"`, additive `pricing: {input_credits_per_1m, output_credits_per_1m}`); a pool's listed context is the smallest eligible member context.
- A 402 reserve refusal distinguishes insufficient free credits from credits held by in-flight requests. OpenAI and Responses use `insufficient_credits` as the error type; a held-budget refusal has `in_flight_budget_exhausted` as its code and `Retry-After: 5`. `/v1/messages` retains Anthropic's `invalid_request_error` type.
- A client disconnect aborts the upstream call and is charged as `partial`.
- API keys are looked up by SHA-256 hash. `x-api-key` is accepted on `/v1/chat/*`, `/v1/messages` and, through the in-process chat call, `/v1/responses`. Not on `/v1/models` or dashboard routes.
- CORS allows one origin, `NEXT_PUBLIC_APP_URL` (`app.ts`).
- OpenAI error statuses come from `normalizeUpstreamError` in `domain/router/upstream.ts`. Changing them changes the client contract: ask the owner first.
- The body size limit runs before authentication and JSON parsing.
- Upstream base URLs come from the database, never from client input.
- The request id is generated by the server; a client's `X-Request-Id` is ignored.
- Clients never receive upstream text, provider names, provider model ids or upstream status.
- Do not log API keys, prompts, request bodies or provider credentials. A short excerpt of an upstream 4xx message is logged for debugging; do not widen it.
- Do not run migrations or seeds against production.
- Every behaviour change has a test that fails before it and passes after.

## OpenAI requests

With `NORMALIZE_OPENAI` on: missing or `null` content becomes `""`, a text-only part array becomes a string, `developer` becomes `system`, an empty `tool_calls` is dropped, and tool calls and results are repaired into pairs. `n` and `best_of` other than 1 are refused. When both output caps are sent, the smaller applies to both.

A stream always ends with `data: [DONE]` and sends `: keepalive` while idle. An upstream that sends nothing for `UPSTREAM_STREAM_IDLE_TIMEOUT_MS` (60 s) ends the stream with code `provider_timeout` and a message naming the limit; any other break is a generic error chunk. Every break is logged once as `[gateway] upstream stream broke` (metadata only) and an idle one is recorded as `stream_idle_timeout`; a speculative reserve refusal aborts upstream and sends the corresponding billing code and message. A normal upstream completion before a late reserve refusal keeps the existing response behavior.

`/v1/responses` translates chat error chunks into `response.failed`, preserving their code and message. It must not emit `response.completed` after an error chunk.

## Anthropic requests

| Anthropic | Sent upstream |
|---|---|
| `system` | system message, text blocks joined with a newline |
| image block (base64 or URL) | `image_url` part |
| `tool_use` | `assistant.tool_calls[]`, ids limited to `[a-zA-Z0-9_-]` |
| `tool_result` | `role: "tool"`; `is_error` adds the prefix `[tool error]` |
| `tools[].input_schema` | `function.parameters` |
| `tool_choice` `auto` / `any` / `tool` / `none` | `auto` / `required` / named function / `none` |
| `stop_sequences`, `metadata.user_id` | `stop`, `user` |
| `thinking`, `cache_control`, `top_k` | dropped |

Consecutive turns of one role are merged, and `max_tokens` is clamped to the served entry's context and output limits (and the reserved output cap on pool requests).

- Model: every id starting with `claude` or containing `sonnet` resolves to `ANTHROPIC_DEFAULT_MODEL`; unset gives `503`. `/v1/models` lists the alias `claude-sonnet-4-5`.
- `count_tokens` is computed locally (characters / 4) and never calls a provider.
- Stop reason: any tool call gives `tool_use`, `length` gives `max_tokens`, otherwise `end_turn`.
- Stream: `message_start`, then content blocks, `message_delta`, `message_stop`. Text streams as it arrives; tool calls are sent at the end. Reasoning is not forwarded. Idle heartbeat is `: ping`, failure is `event: error`, and there is no `[DONE]`. Billing reserve refusals use `invalid_request_error`; upstream failures remain `api_error`, and an idle upstream carries the same message as on chat completions.
- Upstream errors: 400 and 422 give `invalid_request_error`, 401 `authentication_error`, 429 `rate_limit_error`, 503 and 529 `overloaded_error` (529), a refused image `invalid_request_error` (400), everything else `api_error` (500).

## Capability matrix

Each `model_provider_pool` row declares what its provider can do (`packages/db/src/schema.ts`). A request that uses tools or images prefers entries that can serve it. When none can do the tools it is refused with `400 unsupported_capability` before reserving; images are never a reason to refuse (see below). An entry with `reasoning_echo_required` gets `reasoning_content` re-sent from a per-process cache, and `tool_choice: required` becomes `auto` on the Anthropic route.

A model without pool rows reads images only when its `capabilities` claim `vision` or `multimodal`. When no entry can read the image, or the provider refuses it (404 "No endpoints found that support image input", or an explicit 400/415/422 refusal), the request is still served: each image becomes a note telling the model it cannot see it (`domain/images.ts`), and a refusal is retried once without images and not counted against the circuit. When the latest message carried the image, the answer starts with "This model cannot see images, so this answer is based on your text only." That sentence is not billed.

## Provider failures

The gateway never answers an inference request with 502 or 504: the proxy in front replaces those with its own page. A failed or slow provider is `503` with code `provider_error` or `provider_timeout` on chat completions and Responses, and a fixed sentence from `domain/client-messages.ts`. No provider text or status reaches the client.

The reasoning cache and provider key cooldowns are per process, so two nodes do not share them.

## Environment

| Variable | Default | Effect |
|---|---:|---|
| `ANTHROPIC_ENABLED` | false | mounts `/v1/messages` |
| `ANTHROPIC_DEFAULT_MODEL` | unset | target of all Claude aliases |
| `ANTHROPIC_MAX_BODY_BYTES` | 33554432 | body cap for `/v1/messages` |
| `ANTHROPIC_TTFB_TIMEOUT_MS` | 30000 | Anthropic streaming, time to headers |
| `ANTHROPIC_TOTAL_TIMEOUT_MS` | 180000 | Anthropic, per attempt |
| `GATEWAY_MAX_BODY_BYTES` | 10485760 | body cap for chat completions and responses |
| `MAX_MESSAGES` | 2000 | both protocols |
| `UPSTREAM_TTFB_TIMEOUT_MS` | 15000 | OpenAI streaming, time to headers |
| `UPSTREAM_TOTAL_TIMEOUT_MS` | 55000 | per attempt; a live stream may run longer. `UPSTREAM_TIMEOUT_MS` is read when it is unset |
| `UPSTREAM_STREAM_IDLE_TIMEOUT_MS` | 60000 | longest silence inside a stream |
| `SSE_HEARTBEAT_MS` | 15000 | heartbeat interval |
| `NORMALIZE_OPENAI` | true | OpenAI message cleanup |
| `RESPONSES_API_ENABLED` | false | mounts `/v1/responses` |
| `POOL_ENABLED` | true | use `model_provider_pool` rows |
| `MAX_POOL_ATTEMPTS` | 3 | attempts per model request; a pool-slug request uses the pool's `max_attempts` instead |
| `PARTIAL_BILLING_UPSTREAM_BREAK` | charge | `refund` to not charge a stream the upstream broke |
| `SPECULATIVE_DISPATCH` | true | dispatch while reserving |
| `REASONING_ECHO_TTL_MS` / `REASONING_ECHO_MAX_ENTRIES` | 900000 / 512 | reasoning cache bounds |
| `JOB_LEASE_ENABLED` | true | one node runs each background job |
| `REQUIRE_REDIS` | false | refuse to boot without `REDIS_URL` |

## Not built

- Native Anthropic upstreams. Only worth adding if translation fails a measured Claude Code task.
- Parallel-tool and usage-in-stream flags are stored but not enforced per request.
- Capabilities of the official DeepSeek, Qwen and Kimi endpoints are unverified (`docs/api/COMPAT_NOTES.md`).

## Commands

```bash
pnpm --filter @morphic/api typecheck
pnpm --filter @morphic/api lint
pnpm --filter @morphic/api test    # needs .env.test pointing at a local test database
```
