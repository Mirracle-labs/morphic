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
* **400**: Bad Request (e.g., Invalid JSON, missing parameters)
* **401**: Unauthorized (Missing, expired, or invalid credentials)
* **402**: Payment Required (Insufficient credits)
* **429**: Too Many Requests (Rate limit or concurrency limit exceeded)
* **503**: The model is temporarily unavailable, or took too long. Safe to retry. Inference endpoints do not use 502 or 504.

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
If the model requested is deprecated and redirected to a newer model, the API will include an `X-Morphic-Warning` header in the response.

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
      "replacement_model_alias": null
    }
  ]
}
```

### Retrieve Model
Retrieves a model instance, providing basic information about the model.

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

### Get Balance
Retrieve the current credit balance of the user.

* **URL**: `/v1/account/balance`
* **Method**: `GET`
* **Auth**: Session Token

**Response**
```json
{
  "credits": 150000,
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
      "credits_consumed": 2220,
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
      "amount": -2220,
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
