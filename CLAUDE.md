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

Before changing a backend feature, check `docs/features/README.md`. If a file you change is listed in a feature document, update that document in the same change and run `pnpm check:docs`.

## No guessing

These rules bind every agent, working alone or with another.

- Before using a function, field, environment variable or route, find where it is defined. If it is not there, say so; do not create it silently.
- A claim about behaviour cites `file:line`.
- "Done" comes with the output of the typecheck and of the relevant tests.
- For a library API, check the installed version or its documentation, not memory.

A Stop hook (`scripts/agent-typecheck.sh`) type-checks changed TypeScript and asks the agent to keep working, once, when it fails. It does not run tests, and passing it is not proof the work is correct. It has not yet been observed blocking in a live agent session.

## Working with a second agent

These rules bind every agent that works here together with another one, for example Claude Code delegating to Copilot CLI. Both read this file.

- With Herdr, delegate to the agent in the neighbouring pane, not to a headless run.
- The receiving agent checks the task against the code before acting. It refuses or corrects what the code does not support.
- The delegating agent checks the result itself (reads the diff, runs the commands) before reporting it. A report from the other agent is a claim, not evidence.
- Neither assumes or invents. What the code does not establish is reported as "not found".
- Disagreements are stated with evidence: `file:line` or command output.
- Only one agent edits a given file at a time.
- A denied permission is reported to the user. Neither agent retries by another route, or does the denied work for the other, until the user says so.
- Never switch off a safety check to make something run, such as `SKIP_TEST_GUARD` for the test database guard.

## apps/api layout

`routes/` mounts endpoints (`anthropic`, `quickstart` and `webhooks` hold their handlers too), `handlers/` holds the other request handlers, `responses/` translates the Responses API, `openapi/` only describes the API for `/openapi.json`, `domain/` holds routing, completion and protocol logic, `middleware/` holds auth and guards. `lib/` is split into `db-sync/`, `payments/`, `infra/` (Redis, job leases, intervals, runtime env) and single helpers at its root.

## apps/web admin actions

An admin action never fails or succeeds silently. A server action in `apps/web/src/lib/admin-actions/` that an admin form calls returns `AdminActionResult` (`apps/web/src/lib/admin-action-result.ts`): `{ ok, message }`, with a specific message in both languages for success, refusal and not-found. It never ends in a bare `return;`. The form is `ActionForm` (`apps/web/src/app/admin/_components/action-form.tsx`), which locks the button while the action runs, asks for confirmation when `confirm` is set (use it for deletes, suspensions and anything that moves credits), and shows the result. Results go to one toast host in the admin layout (`apps/web/src/lib/admin-toast.ts`), not to state inside the form, because a successful action often removes its own row. An action refused for a lapsed admin OTP throws; `ActionForm` sends the admin to `/admin/verify` instead of showing an error.

## Local development

Postgres and Redis: `docker compose up -d postgres redis`, or local installs. The DB layer picks the driver from the `DATABASE_URL` host: Neon (HTTP/WS) for `*.neon.tech`, postgres-js otherwise (`packages/db/src/index.ts`).

```bash
pnpm db:migrate && pnpm db:seed
pnpm dev            # web :3000, api :8787
pnpm typecheck
pnpm lint
```

## Tests

Tests live in each package's `test/` directory, mirroring `src/`, and use `node:test`.

- `pnpm test`: web library tests, then the API suite.
- `pnpm test:api`: API suite (node:test through tsx, real database). Settings come from `.env.test`; see `.env.test.example`.
- `pnpm --filter @morphic/shared test`: credit math and shared helpers. `pnpm test` does not run these.

CI (`.github/workflows/ci.yml`) runs typecheck, lint, the docs check, all three test suites, the web build (`next build`, no secrets needed) and the DB tests (`packages/db/test/billing.tokenomics.test.ts`, `packages/db/test/catalog-delete.test.ts`) on every pull request. It fails if an API test is skipped. It does not click through the UI and it does not deploy: a green run does not mean the dashboard shows the change.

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
