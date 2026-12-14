# Morphic

AI gateway with OpenAI- and Anthropic-compatible APIs and credit billing. pnpm + turbo monorepo.

| Path | What it is |
|---|---|
| `apps/api` | Hono gateway |
| `apps/web` | Next.js dashboard and admin |
| `packages/db` | Drizzle/Postgres schema, billing, migrations, mirror tooling |
| `packages/shared` | Credit math, key and crypto utilities |
| `docs/` | Documentation, indexed in `docs/README.md` |

Before changing the gateway protocol, routing or streaming, read `apps/api/AGENTS.md`.

## apps/api layout

`routes/` mounts endpoints, `handlers/` holds request handlers, `domain/` holds routing, completion and protocol logic, `middleware/` holds auth and guards. `lib/` is split into `db-sync/`, `payments/`, `infra/` (Redis, job leases, intervals, runtime env) and single helpers at its root.

## Local development

Postgres and Redis: `docker compose up -d postgres redis`, or local installs. The DB layer picks the driver from the `DATABASE_URL` host: Neon (HTTP/WS) for `*.neon.tech`, postgres-js otherwise (`packages/db/src/index.ts`).

```bash
pnpm db:migrate && pnpm db:seed
pnpm dev            # web :3000, api :8787
pnpm typecheck
pnpm lint
```

## Tests

- `pnpm test`: web library tests, then the API suite.
- `pnpm test:api`: API suite (node:test through tsx, real database). Settings come from `.env.test`; see `.env.test.example`.
- `pnpm --filter @morphic/shared test`: credit math and shared helpers. `pnpm test` does not run these.

Check that `.env.test` points at a test database before running the API suite, because it writes and deletes data. The mirror integration tests need their own extra databases, and those need every migration too.

## Database changes

Edit `packages/db/src/schema.ts`, then `pnpm db:generate`. Production uses logical replication to a local Postgres mirror, which copies rows but not schema: run each migration on the mirror first, then on the primary. Follow `docs/workflows/db-migration.md`.

## Documentation and the public repository

This repository is public.

- Write all documentation and Markdown in English.
- Documents go in `docs/`, not in the root or `apps/`.
- Do not commit audits, security findings or work reports.
- Do not write real database hosts, server IPs, local file paths or credentials in any tracked file. Use placeholders.
- Server notes go in `docs/operations/SERVER.md`, which is git-ignored.

<!-- antislop:start -->
## antislop

For UI, copy, people, mobile layout or code comment work, use the matching skill from the `antislop@anti-slop` plugin: `antislop:antislop-ui`, `-copywriting`, `-human`, `-layoutmobile` or `-code`. Before starting, ask the user whether antislop applies during the work or after it is done.
<!-- antislop:end -->
