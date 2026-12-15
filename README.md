# Morphic

One API to access multiple AI models, with unified credit billing.

```text
Base URL: https://api.morphic.xxx/v1
API Key:  mp-xxxxxxxx
Model:    deepseek-v4
```

## What is Morphic?

Morphic is a unified AI gateway. Instead of integrating each AI provider
separately, developers use a single OpenAI-compatible API and switch between
models (DeepSeek, Qwen, Kimi, and more) from one account and one credit system.

## Environment & Quick Start

Morphic has two separate environments that you can switch between:
- **Development (`.env.development`)**: web at `http://localhost:3000`, API at `http://localhost:8787`, sandbox payments (Duitku and PayPal sandbox).
- **Production (`.env.production`)**: production domain `https://morphic-api.web.id`, port 3001 (VPS behind a reverse proxy), live payments.

```bash
# 1. Switch to the development environment
pnpm env:dev

# Show the active environment at any time
pnpm env:status

# 2. Start the database and dev servers
pnpm install
pnpm db:migrate && pnpm db:seed
pnpm dev                   # web :3000, api :8787

# 3. Run the tests
pnpm test:web              # frontend unit tests
pnpm test:api              # API tests against a real database: use a disposable one (.env.test)
pnpm --filter @morphic/shared test   # credit math and shared helpers (`pnpm test` skips these)
pnpm typecheck && pnpm lint && pnpm check:docs
```

First admin: sign in once with Google, then run
`pnpm --filter @morphic/db make-admin you@example.com`.

## Example Request

```bash
curl http://localhost:8787/v1/chat/completions \
  -H "Authorization: Bearer mp-xxxxxxxx" \
  -H "Content-Type: application/json" \
  -d '{"model": "deepseek-v4", "messages": [{"role": "user", "content": "Hello"}]}'
```

## Project Structure

```text
apps/web       Dashboard + admin (Next.js, Google OAuth via Better Auth)
apps/api       API gateway (Hono) — /v1/*, streaming, webhooks
packages/db    Postgres schema (Drizzle) + billing domain service
packages/shared Shared contracts, credit math, API key utilities
```

## Documentation

- [Documentation index](./docs/README.md) — features, workflows, operations
- [API reference](./docs/api/API_DOCUMENTATION.md) — endpoints and error responses
- [Contributing](./CONTRIBUTING.md) — how to contribute
- [Code of Conduct](./CODE_OF_CONDUCT.md) — community standards
- [Security Policy](./SECURITY.md) — reporting vulnerabilities
- [License](./LICENSE) — Apache 2.0

## License

Apache License 2.0 — see [LICENSE](./LICENSE).
