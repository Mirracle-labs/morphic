<div align="center">

# Morphic

**One API for every AI model. One balance for every request.**

An OpenAI- and Anthropic-compatible gateway with provider failover, model pools
and credit billing that settles to the token.

[![License](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](./LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6.svg)](./tsconfig.base.json)
[![Hono](https://img.shields.io/badge/gateway-Hono-e36002.svg)](./apps/api)
[![Next.js](https://img.shields.io/badge/dashboard-Next.js-000000.svg)](./apps/web)
[![Postgres](https://img.shields.io/badge/data-PostgreSQL%20%2B%20Redis-336791.svg)](./docker-compose.yml)

[Quick start](#quick-start) · [How it works](#how-it-works) · [API](#api-surface) · [Docs](./docs/README.md) · [Contributing](./.github/CONTRIBUTING.md)

</div>

---

```text
Base URL   https://api.example.com/v1
API key    mp-xxxxxxxxxxxxxxxx
Model      deepseek-v4
```

Point any OpenAI or Anthropic SDK at Morphic, change the base URL and the key,
and keep your code. Morphic picks the provider, retries on the next one when a
provider fails, and charges the exact tokens used.

## Highlights

| | |
|---|---|
| **Drop-in compatible** | `POST /v1/chat/completions`, `POST /v1/messages`, `POST /v1/responses`, `GET /v1/models`. Streaming over SSE. |
| **Never down on one provider** | Model pools with weighted routing, per-key cooldown, circuit breakers and instant failover to the next candidate. |
| **Billing you can audit** | Every request reserves credits, then settles to actual usage. `credit_ledger` is the source of truth, and settlement never charges more than the reservation. |
| **Packs, passes and balance** | Token packs, unlimited daily passes and pay-as-you-go balance, paid through Duitku or PayPal with signed, deduplicated webhooks. |
| **Safe by construction** | API keys stored only as SHA-256 hashes, provider credentials encrypted at rest, per-key rate and concurrency limits. |
| **Operator ready** | Admin console for users, models, pools, providers, packages, abuse and audit. Local Postgres mirror with failover. English and Indonesian UI. |

## How it works

```mermaid
flowchart LR
    C["Your app<br/>OpenAI or Anthropic SDK"] -->|"mp- key"| G["Morphic gateway<br/>Hono"]
    G --> A["Auth, limits,<br/>reserve credits"]
    A --> R["Router<br/>pools, weights, circuits"]
    R -->|"first choice"| P1["Provider A"]
    R -.->|"failover"| P2["Provider B"]
    R -.->|"failover"| P3["Provider C"]
    G --> S["Settle to actual tokens<br/>credit ledger"]
    S --> D[("PostgreSQL")]
    G <--> X[("Redis")]
    W["Dashboard and admin<br/>Next.js"] --> D
    W -->|"writes"| G
```

1. **Reserve.** The gateway estimates the cost and holds credits before it calls any provider.
2. **Route.** The router builds an ordered candidate list from the model's pool and tries it in turn.
3. **Settle.** The final usage replaces the estimate. The unused part is refunded in the same transaction.

## Quick start

You need Node.js, pnpm and Docker.

```bash
pnpm install
cp .env.example .env              # fill in the secrets
docker compose up -d postgres redis
pnpm db:migrate && pnpm db:seed
pnpm dev                          # dashboard :3000, gateway :8787
```

Sign in once with Google, then make yourself admin:

```bash
pnpm --filter @morphic/db make-admin you@example.com
```

Send a request:

```bash
curl http://localhost:8787/v1/chat/completions \
  -H "Authorization: Bearer mp-xxxxxxxx" \
  -H "Content-Type: application/json" \
  -d '{"model": "deepseek-v4", "messages": [{"role": "user", "content": "Hello"}]}'
```

Switch between the development and production env files with `pnpm env:dev`, `pnpm env:prod`
and `pnpm env:status`. The templates live in [`deploy/env/`](./deploy/env).

## API surface

| Endpoint | Purpose |
|---|---|
| `POST /v1/chat/completions` | OpenAI chat, tools, streaming |
| `POST /v1/messages` | Anthropic Messages, including `count_tokens`. Off by default: set `ANTHROPIC_ENABLED=true`. |
| `POST /v1/responses` | OpenAI Responses |
| `GET /v1/models` | Models you can route to right now |
| `GET /openapi.json` | OpenAPI document |

Full reference with error codes: [`docs/api/API_DOCUMENTATION.md`](./docs/api/API_DOCUMENTATION.md).

## Repository

```text
apps/
  api/            Gateway (Hono): /v1/*, streaming, webhooks, billing hooks
  web/            Dashboard and admin console (Next.js, Better Auth)
packages/
  db/             Drizzle schema, migrations, billing domain, DB mirror tooling
  shared/         Credit math, crypto and key utilities, shared contracts
deploy/           Nginx and environment templates
docs/             Features, workflows, operations, API notes
scripts/          CI checks and developer tools
```

Each package keeps its tests in its own `test/` directory, mirroring `src/`. Tests use `node:test`.

## Develop

```bash
pnpm typecheck && pnpm lint && pnpm check:docs
pnpm test:web                        # web library tests
pnpm test:api                        # gateway tests, real database (.env.test)
pnpm --filter @morphic/shared test   # credit math and shared helpers
pnpm build
```

The API suite writes and deletes data, so point `.env.test` at a disposable database.
Start with [`CONTRIBUTING.md`](./.github/CONTRIBUTING.md); gateway internals are in
[`apps/api/AGENTS.md`](./apps/api/AGENTS.md).

## Security

Please report vulnerabilities privately. See [`SECURITY.md`](./.github/SECURITY.md).

## License

Apache License 2.0. See [`LICENSE`](./LICENSE) and [`NOTICE`](./NOTICE).
