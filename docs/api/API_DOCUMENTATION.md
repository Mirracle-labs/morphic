# Morphic AI Gateway - API Reference

Welcome to the Morphic AI Gateway API documentation. Our API is designed to be fully compatible with the OpenAI specification for inference, while providing robust endpoints for account and key management.

## Base URL
All API requests should be prefixed with the following base URL:
```text
http://localhost:8787
```
*(In production, replace with your actual API domain, e.g., `https://api.yourdomain.com`)*

---

## Authentication

Morphic AI Gateway uses two distinct authentication mechanisms depending on the endpoint you are accessing.

### 1. API Key Authentication (Inference)
Used for all AI model interaction endpoints (e.g., `/v1/chat/completions`). API keys start with the `mp-` prefix.
Pass the API key in the `Authorization` header as a Bearer token.

```http
Authorization: Bearer mp-your-api-key
```

### 2. Session Authentication (Management)
Used for account, usage, and API key management endpoints. Session tokens are typically provided via your frontend's authentication system (Better Auth).
Pass the session token via the `Authorization` header OR via Cookies.

```http
Authorization: Bearer your-session-token
# OR
Cookie: better-auth.session_token=your-session-token
```

---

## Error Handling

All API errors follow a consistent JSON structure.

```json
{
  "error": {
    "message": "Human readable error description",
    "type": "invalid_request_error | auth_error | rate_limit_error | server_error | insufficient_credits",
    "code": "specific_error_code",
    "details": [] // Optional field for validation errors
  }
}
```

### HTTP Status Codes
* **200/201**: Success
* **400**: Bad Request (e.g., Invalid JSON, missing parameters, unsupported capability, the prompt is too long for every member of a pool, or a PayPal checkout below the $5.00 minimum with code `paypal_below_minimum`)
* **401**: Unauthorized (Missing, expired, or invalid credentials)
* **402**: Payment Required (Insufficient credits)
* **429**: Too Many Requests (Rate limit or concurrency limit exceeded)
* **503**: The model is temporarily unavailable, or took too long. Safe to retry. Inference endpoints do not use 502 or 504. A pool with no eligible member returns `503` with code `provider_not_configured` and no `Retry-After`.

An image sent to a model that cannot read images does not fail the request. The model receives a note in place of the image, and when the image was just sent the answer starts with `⚠️ This model cannot see images, so this answer is based on your text only.` Anything the model says about the image is a guess.

### 402: Credit budget

OpenAI-compatible endpoints and `/v1/responses` return `type: "insufficient_credits"` for both billing refusals. If the free budget is insufficient, the code is `insufficient_credits` and the message is `Not enough credits: this request needs {required} credits and {available} are available.` If another request is holding enough credits, the code is `in_flight_budget_exhausted` and the response includes `Retry-After: 5`. When fewer credits are free than required, the message is `Your other requests are holding credits: this one needs {required} and {available} are free. Retry when they finish.` If a concurrent reservation leaves an apparent free balance at or above the required amount even after the retry, the message omits that misleading balance: `Your other requests are holding credits: this one needs {required}. Retry when they finish.`

When only a model's pass allowance is held, the message omits credit amounts: `Your other requests are using this pass's remaining allowance. Retry when they finish.` A message may add `You can also lower the output token limit.` when the free credit budget can cover the prompt and at least one output token, except when the held response omits an apparent sufficient balance. `/v1/messages` uses Anthropic's `invalid_request_error` type with the same billing message and `Retry-After` behavior.

### Errors inside a stream

A stream that has already started keeps status `200` and reports the failure as an error event. When the provider sends nothing for longer than the idle limit (60 seconds by default), the message is `The model sent no data for {N} seconds, so the response was cut. Retry, or ask for a smaller output.`, with code `provider_timeout` on the OpenAI-compatible endpoints and `/v1/responses`, and type `api_error` on `/v1/messages`. Any other provider break reads `upstream provider error`.

---

## 1. Inference API (OpenAI Compatible)

These endpoints require **API Key Authentication**.

### Create Chat Completion
Creates a model response for the given chat conversation.

* **URL**: `/v1/chat/completions`
* **Method**: `POST`
* **Auth**: API Key

**Request Body**
```json
{
  "model": "MiniMaxAI/MiniMax-M2.7",
  "messages": [
    {
      "role": "system",
      "content": "You are a helpful assistant."
    },
    {
      "role": "user",
      "content": "Hello!"
    }
  ],
  "stream": false,
  "max_tokens": 1000,
  "temperature": 0.7
}
```

**Response (Non-Streaming)**
Returns a standard OpenAI chat completion response object.

**Special Headers**
Every successful completion (stream and non-stream, including `/v1/messages` and `/v1/responses`) includes `X-Morphic-Served-Model: <servedPublicModelId>`. For a pool-slug request this is the member model that served it; the response `model` field remains what the client sent. If the model requested is deprecated and redirected to a newer model, the API also includes an `X-Morphic-Warning` header in the response. Non-stream successful completions also include `X-Morphic-Charge: <credits>` (see **Response charge** below); stream responses do not send this header because headers start before billing counts are final.

Pool slugs (case-insensitive, matching `normalizeModelId`) are accepted in `model` when no model has that exact public id. Pool requests are served by the pool's member models at the pool price, may fail over to another member before the first byte, and never dispatch speculatively. A prompt longer than every eligible member's context returns `400 invalid_request_error` with code `prompt_too_long` and a clear message. A pool with no eligible member returns `503 provider_not_configured` without `Retry-After`.

Optional `X-Session-Id` header enables sticky pool routing: requests with the same header value for the same pool and API key prefer the same member model (sticky state expires after the pool's `sticky_ttl_seconds`; failover rewrites it to the member that served). Without the header, the pool hashes a bounded system + first-user text prompt. Share caps (`pool_max_share_bps` per member with `share_window_minutes`/`share_min_sample`) may move a member to overflow after enough served requests; they never exclude it. `X-Session-Id` is also forwarded through `/v1/responses` and allowed by CORS.

#### Cached input tokens

Provider-reported cached input tokens (`usage.prompt_tokens_details.cached_tokens`, a non-negative integer; otherwise 0) are billed separately from uncached input. Uncached prompt tokens use the input rate and cached tokens use the cached input rate; when no cached rate is configured (null) or it equals the input rate, the whole prompt is billed with one rounding ceiling exactly as before. The gateway clamps cached tokens to the prompt range, stores `usage_records.cached_tokens`, and computes recorded upstream cost with the cached upstream cost when configured. Reservations still assume no cache (a safe upper bound).

OpenAI-compatible responses preserve `prompt_tokens_details.cached_tokens` when usage is returned, and `/v1/responses` reports it in `usage.input_tokens_details.cached_tokens`. On `/v1/messages`, Anthropic clients receive `input_tokens = max(0, prompt − cached)` and `cache_read_input_tokens = cached` when non-zero; streaming reports `cache_read_input_tokens` on the final `message_delta` (after `message_start`, which is sent before upstream usage arrives). Admin model/pool/entry forms configure cached prices and upstream costs, `/admin/pools` and `pnpm db:pool-report` show cached price, cost, margin and cached-limit flags, and a rate change rescales stored cached upstream costs too.

#### Response charge

Every successful completion reports how many **credits** it was charged, equal to `usage_records.credits_consumed` for that request. The same value is calculated for model and pool requests with one shared pure billing function (uncached input at the input rate, cached input at the cached rate, output at the output rate, clamped to the reservation estimate), so the reported number and the stored usage record cannot diverge. Unlimited passes report `0`; error/refunded rows also report `0`.

* **`/v1/chat/completions` (non-stream):** `usage.charge_credits` in the response body and `X-Morphic-Charge: <credits>` in the response headers. If the upstream omitted `usage`, the gateway still attaches `usage` with `prompt_tokens`, `completion_tokens`, `total_tokens` and `charge_credits` using the same counts it settles.
* **`/v1/chat/completions` (stream):** only when the request set `stream_options.include_usage: true`, the final usage chunk (`choices: []`) contains `usage.charge_credits`. The usage chunk is emitted after the upstream stream completes normally and before `data: [DONE]`; if the stream breaks, the usage chunk is not emitted. When the client did not request usage, no usage chunk and no charge field are sent.
* **`/v1/responses`:** non-stream responses include `usage.charge_credits` and the `X-Morphic-Charge` header; streamed `response.completed` (or terminal response) events include `usage.charge_credits` inside the converted `usage` object. A broken/refunded stream emits `response.failed` without a misleading charge value.
* **`/v1/messages` (Anthropic):** non-stream responses include `usage.charge_credits` inside the Anthropic `usage` object and the `X-Morphic-Charge` header; streamed responses include `usage.charge_credits` on the final `message_delta` event. Broken/refunded streams emit an error event instead of a `message_delta`, so no misleading charge is sent.

`X-Morphic-Charge` is exposed by CORS and passed through `/v1/responses` on non-stream responses only. Values are in credits (the same unit as balance, usage records and model pricing), not Rupiah; converting credits to Rupiah is not promised by the API and callers should not treat the field as a fixed currency quote.

#### Tool Calling & Agentic Clients (OpenCode, Cline, Cursor, Continue)
Morphic Gateway fully supports OpenAI tool calling and agentic workflows. When an assistant turn contains only tool calls, `"content": null` is accepted, and all tool calling fields (`tool_calls`, `tool_call_id`) are preserved intact when forwarded to the upstream provider:

```json
{
  "model": "deepseek-v4.1",
  "messages": [
    { "role": "user", "content": "Calculate 2+2" },
    {
      "role": "assistant",
      "content": null,
      "tool_calls": [
        {
          "id": "call_calc_1",
          "type": "function",
          "function": {
            "name": "calculator",
            "arguments": "{\"expression\":\"2+2\"}"
          }
        }
      ]
    },
    {
      "role": "tool",
      "tool_call_id": "call_calc_1",
      "content": "4"
    }
  ]
}
```

---

### List Models
Lists the currently available models, and provides basic information about each one.

* **URL**: `/v1/models`
* **Method**: `GET`
* **Auth**: API Key

**Response**
```json
{
  "object": "list",
  "data": [
    {
      "id": "MiniMaxAI/MiniMax-M2.7",
      "object": "model",
      "created": 0,
      "owned_by": "morphic",
      "display_name": "MiniMax M2.7",
      "context_length": 32768,
      "capabilities": [],
      "status": "active",
      "replacement_model_alias": null,
      "type": "model",
      "pricing": {
        "input_credits_per_1m": 520000,
        "output_credits_per_1m": 1040000
      }
    },
    {
      "id": "fast-chat",
      "object": "model",
      "created": 0,
      "owned_by": "morphic",
      "display_name": "Fast chat",
      "context_length": 32768,
      "capabilities": ["chat"],
      "status": "active",
      "replacement_model_alias": null,
      "type": "pool",
      "pricing": {
        "input_credits_per_1m": 520000,
        "output_credits_per_1m": 1040000
      }
    }
  ]
}
```

`pricing` is the sell price in credits per 1M tokens; at the base rate, 1x is Rp 4,000 per 1M tokens. Package prices are not derived from that rate: Rupiah and USD packages use the admin-set `price_cents` and `currency` stored on the package; for IDR-priced packages, USD PayPal checkout converts the stored Rupiah price at the active IDR/USD rate, then applies the PayPal fee pass-through and minimum (USD-priced packages use the stored USD price plus the fee). The base-rate constants are used for display/list-price calculations, low-balance thresholds, and catalog tooling; a Rp 1 balance top-up grants 244 credits only when the package's `credit_allowance` is configured that way. Model entries have `type: "model"`; routable active pools have `type: "pool"`, pool pricing and the smallest eligible member context length.

### Retrieve Model
Retrieves a model instance, providing basic information about the model or a routable pool slug.

* **URL**: `/v1/models/:id`
* **Method**: `GET`
* **Auth**: API Key

---

## 2. API Key Management

These endpoints require **Session Authentication**.

### Create API Key
Generate a new API key for inference.

* **URL**: `/v1/keys`
* **Method**: `POST`
* **Auth**: Session Token

**Request Body**
| Field | Type | Description |
|---|---|---|
| `name` | `string` | **Required.** A descriptive name for the key. |
| `expiresIn` | `string` | **Optional.** One of `"none"`, `"30d"`, `"90d"`. Default is `"none"`. |

**Response (201 Created)**
*⚠️ Note: The full raw `key` is returned only here and by rotation, once each.*
```json
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "name": "Production Key",
  "prefix": "mp-a1b2c3d",
  "key": "mp-a1b2c3d4e5f6...",
  "status": "active",
  "expires_at": "2026-10-10T00:00:00.000Z",
  "created_at": "2026-09-10T00:00:00.000Z"
}
```

### List API Keys
Retrieve a list of all API keys owned by the user.

* **URL**: `/v1/keys`
* **Method**: `GET`
* **Auth**: Session Token

**Response**
```json
{
  "data": [
    {
      "id": "550e8400-e29b-41d4-a716-446655440000",
      "name": "Production Key",
      "prefix": "mp-a1b2c3d",
      "status": "active",
      "expires_at": null,
      "last_used_at": "2026-09-09T12:00:00.000Z",
      "created_at": "2026-09-01T00:00:00.000Z",
      "revoked_at": null
    }
  ]
}
```

### Rotate API Key
Creates a replacement key. The old key keeps working for a grace period.

* **URL**: `/v1/keys/:id/rotate`
* **Method**: `POST`
* **Auth**: Session Token

**Request Body** (optional)
| Field | Type | Description |
|---|---|---|
| `gracePeriodSeconds` | `number` | `3600`, `86400` (default) or `604800`. |

**Response (201 Created)**: the same fields as Create API Key, including the new raw `key`, plus `rotated_from` with the old key's `id` and `expires_at`.

### Delete API Key
Permanently deletes an API key.

* **URL**: `/v1/keys/:id`
* **Method**: `DELETE`
* **Auth**: Session Token

**Response**
```json
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "deleted": true
}
```

---

## 3. Account & Billing

These endpoints require **Session Authentication**.

### PayPal checkout pricing

PayPal checkout converts the package price to USD at the active IDR/USD rate (fallback 19,100), then passes through PayPal's fee (+5% + $0.35, rounded up in integer cents) and enforces a $5.00 minimum total. Packages whose fee-inclusive total is below $5.00 are QRIS-only in the dashboard, and `POST /v1/payments/paypal/create-order` returns HTTP 400 with code `paypal_below_minimum`. Resumed open PayPal invoices keep their stored fee-inclusive amount instead of applying the fee a second time.

### Get Balance
Retrieve the current credit balance of the user.

* **URL**: `/v1/account/balance`
* **Method**: `GET`
* **Auth**: Session Token

**Response**
```json
{
  "credits": 4880000,
  "updated_at": "2026-09-10T05:00:00.000Z"
}
```

`updated_at` is `null` when the account has no balance record yet.

### Get Usage History
Retrieve paginated inference usage records (requests, latency, tokens consumed).

* **URL**: `/v1/account/usage`
* **Method**: `GET`
* **Auth**: Session Token

**Query Parameters**
| Parameter | Type | Description |
|---|---|---|
| `page` | `number` | Page number (default: 1) |
| `limit` | `number` | Items per page (default: 20, max: 100) |
| `from` | `string` | ISO Date string to filter records from |
| `to` | `string` | ISO Date string to filter records until |

**Response**
```json
{
  "data": [
    {
      "id": "req-12345",
      "request_id": "c8a4...",
      "model": "MiniMaxAI/MiniMax-M2.7",
      "prompt_tokens": 12,
      "completion_tokens": 105,
      "total_tokens": 117,
      "credits_consumed": 117,
      "latency_ms": 1400,
      "status": "success",
      "streamed": true,
      "created_at": "2026-09-10T06:00:00.000Z"
    }
  ],
  "total": 150,
  "page": 1,
  "limit": 20
}
```

### Get Transaction Ledger
Retrieve paginated ledger history (purchases, top-ups, settlements).

* **URL**: `/v1/account/transactions`
* **Method**: `GET`
* **Auth**: Session Token

**Query Parameters**
| Parameter | Type | Description |
|---|---|---|
| `page` | `number` | Page number (default: 1) |
| `limit` | `number` | Items per page (default: 20, max: 100) |

**Response**
```json
{
  "data": [
    {
      "id": "txn-999",
      "entry_type": "settlement",
      "amount": -117,
      "source_type": "balance",
      "reference": "req-12345",
      "created_at": "2026-09-10T06:00:05.000Z"
    }
  ],
  "total": 45,
  "page": 1,
  "limit": 20
}
```

---

## 4. System / Health

### Health Check
Check if the API gateway is running.

* **URL**: `/health`
* **Method**: `GET`
* **Auth**: None

**Response**
```json
{
  "ok": true
}
```
