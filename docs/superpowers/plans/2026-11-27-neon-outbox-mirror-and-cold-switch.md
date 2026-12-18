# Plan: Logical Replication Mirror (Neon → Local) + Atomic COPY Switch (Local → Cold Neon)

Status: gate H0 and Phases 0–7 done; Phase 8 H2–H4 done 2026-12-10, H5 next (human only) · Written 2026-11-27 · Status updated 2026-11-30 · Replaces the Gemini draft and the earlier outbox version of this plan

This plan is written for an implementing agent (any model size). Follow it literally.
When this plan and your own judgment disagree, follow the plan and report the disagreement.

---

## 0. How to use this plan (read first, every session)

1. **One phase per session.** The human tells you which phase to run. Do only that phase.
2. Before you edit anything, read the whole phase, its **Scope** box and Section 1 (Global rules).
3. When the phase's **Acceptance** checks all pass, stop and write the **Report** (Section 0.1).
   Do not start the next phase.
4. If any **Stop condition** happens, stop right away, change nothing else, and report.
5. **Gate:** do not start Phase 1 until every **H0** box in Phase 8 is checked.
6. Agents may edit this file **only** to update the `Status:` line and Section 0.2 (ticking the phase box and writing a short completion summary) **after** all work and Acceptance checks for that phase are finished. Any other edit to this plan (rules, scope, code, or Phase 8 checkboxes) is forbidden unless the human explicitly instructs it.

### 0.2 Progress (agent updates the completed phase box + summary only after all work and Acceptance checks finish; human-only steps live in Phase 8)

- [x] Plan committed on branch `feat/db-replication-mirror` (commit `0e2c322`, 2026-11-29)
- [x] Phase 0 — done 2026-11-29. Baseline on `morphic_test`: 607 tests, 600 pass, 7 fail, 0 skipped
      (failing: 1 `logger.test.ts` CONNECT_TIMEOUT, 1 `gateway.test.ts` P2-04, 4 `payments.test.ts` and 1 `phase5-payments.test.ts` with status 503; causes not investigated)
- [x] Phase 1 — done 2026-11-29; accepted by the owner with the P1-04 note below.
      - Done: created `mirror-shared.ts`; exported `FreshnessSnapshot`, `readFreshness` and `assertPrimaryNotBehind`;
        added one export line to `index.ts`.
      - Change beyond the first Phase 1 scope (requested by the owner): `TableSyncSpec` and `SYNC_PLAN` moved unchanged to
        `sync-plan.ts`, because loading `sync.ts` first threw `Cannot access 'SYNC_PLAN' before initialization`.
      - Checks: db and api typecheck pass; the moved block is identical to `HEAD`; 26 entries; loading `sync.ts` first now works.
      - Full suite on `morphic_test`: 607 tests, 600 pass, 7 fail, 0 skipped. Same count as Phase 0, but one failure differs:
        `gateway.test.ts` P1-04 failed (ran 122 s, got 200 instead of 429) and the `logger.test.ts` failure did not appear.
        The other 6 match Phase 0 by file and error (payments by status 503).
      - `gateway.test.ts` alone: 37 tests, 36 pass, only P2-04 fails; P1-04 passes in 0.8 s. The full suite was not rerun,
        and why it was slow is not known. P1-04 counts requests per clock minute, so a slow run can fail it again.
- [x] Phase 2 — done 2026-11-29.
      - Done: created `db-clone.ts` (identical to the plan's code block); added one export line to `index.ts`.
      - Checks: db and api typecheck pass, so the `.readable()` / `.writable()` cast fallback was not needed.
        `index.ts` and `db-clone.ts` both load when imported first. No database was used, so clone and compare have not run yet.
      - Open: **KI-1** (end of Phase 2), kept as planned by the owner's decision.
- [x] Phase 3 — done 2026-11-29.
      - Done: created `mirror-replication.ts` (identical to the plan's code block, checked with `diff`); added one export line to `index.ts`.
      - Checks: db and api typecheck pass. `index.ts` and `mirror-replication.ts` both load when imported first, with all 9 functions
        exported. The test suite was not run. No database was used, so no replication function has run yet.
- [x] Phase 4 — done 2026-11-29.
      - Done: 3 mirror CLIs and their package scripts. Typecheck and Acceptance pass; no CLI logic has run against a database.
      - Beyond the plan: `--prepare` refuses `--dry-run` / `--skip-source-check`, writes an audit report and exits 1 if the
        mirror is not active.
      - Open: `db:switch-to-cold` first uses the Local admin URL after cold is committed.
- [x] Phase 5 — done 2026-11-29. All Acceptance checks pass.
      - Done: created `sync-engine.ts` and `db-mirror-monitor.ts` (both identical to the plan's code blocks, checked with `diff`);
        edited `db-failover-monitor.ts`, `db-sync-queue.ts` and `db-sync-log.ts` as listed. No deviation in the code.
      - Checks: db and api typecheck pass. `git status --short` showed only the five allowed files.
      - What happened: the phase was first committed without a test run, because the `.env.test` database check was missing.
        The owner later confirmed that `.env.test` names local `morphic_test`. A first run was stopped and discarded because
        the test Postgres was down; the owner started it and the suite was rerun.
      - Full suite on `morphic_test` (commit `1fa7b09`): 607 tests, 601 pass, 6 fail, 0 skipped, about 101 s. No new failure:
        `gateway.test.ts` P2-04, 4 in `payments.test.ts` and 1 in `phase5-payments.test.ts` (all 5 payment failures got
        status 503) match the baseline. The plan does not record the 4 `payments.test.ts` names, so those were matched by file,
        count and status. The Phase 0 `logger.test.ts` failure did not appear, and P1-04 passed.
      - Open: the run does not show that the `replication` engine works; its log never mentions it. The Phase 6 test list
        calls the health job only in test 13 and has no test for the new guards (queue, boot sync, `runFallbackSyncJob`,
        startup log).
      - How it works:
        - `DB_SYNC_ENGINE` picks the engine. Only the exact value `replication` turns the new one on; anything else,
          including a typo, means `legacy`. The startup log prints `engine=`. To roll back, set `legacy` and restart.
        - With `replication`, the API copies no data: Postgres logical replication does (set up by `db:mirror-bootstrap`).
          Sync-on-write is off (`reason=replication-engine`), and the periodic and boot syncs run a health check instead.
        - The periodic check runs every `DB_SYNC_INTERVAL_MS` (needs `DATABASE_URL_FALLBACK` and a value above 0) under the
          `db-fallback-sync` lease. The boot check skips the lease.
        - The check reads the `morphic_mirror` slot on the active Neon. It does not compare data (`db:mirror-verify` does).
          It is skipped when no fallback is configured or failover is active. First matching row wins:

          | Condition | Result | Alert after |
          |---|---|---|
          | Slot missing | `BLOCKED reason=no-subscriber` | first time, once until the next `ok` |
          | Subscriber not connected, or no confirmed position | `FAIL` | 3 failures in a row (boot: 1) |
          | Position unchanged since the last check and lag > 1 MiB | `FAIL` stalled | 1 |
          | Lag > 64 MiB | `FAIL` | 1 |
          | None of the above | `ok` | no failure alert |
          | The check itself throws | `FAIL` | 3 failures in a row (boot: 1) |

          `FAIL` alerts have a 10-minute cooldown. A `BLOCKED` alert gets no recovery message of its own. The last position is
          kept in memory, so the first check after a restart cannot detect a stall.
        - Startup log: `syncOnWrite=off`; it warns if failover is on and logs an error if the interval is 0. It only
          reports: `DB_FAILOVER_ENABLED=false` is still required and is not enforced.
        - No boot check happens if the startup parity check fails or times out, Local is not usable, the active database is
          unreachable, or `DB_SYNC_ON_BOOT=false`. The periodic check still runs.
      - Known wording gaps, left as the plan says: with `replication`, a `DRIFT` verdict can still log
        "running catch-up sync now" (only the health check runs); the `DB_SYNC_ON_WRITE=false` warning still mentions the
        periodic sync; the comment above `block` mentions only the primary-behind case.
- [x] Phase 6 — done 2026-11-30 (test runs 2026-11-29). Accepted by the owner with the run 2 note below.
      - Done: created `db-mirror.integration.test.ts` with the 13 tests. All 13 passed in all three full-suite runs after the
        schema fix, with no skips and no cleanup warnings.
      - Deviation (approved): the test uses `morphic_mirror_a_test`, `morphic_mirror_local_test` and `morphic_mirror_b_test`
        (created and migrated by the owner), not the three databases named in this plan. `db-switch.integration.test.ts` wipes
        those three, and test files run in parallel. The constants, the database name check in `wipe()` and the skip message
        were changed to match.
      - Deviation (approved): `beforeEach` drops the subscription and slots before the wipe, so an interrupted run cannot
        break the next one.
      - Deviation (outside Scope, approved): in `schema.ts`, `abuseCases.updatedAt` used `now()`, which names the column
        `created_at`. Changed to `updatedAt()`. Before the fix the test file gave 10 pass, 3 fail: every test that reached the
        clone's COPY failed with `42701 column "created_at" specified more than once`. No migration: `0022_abuse_cases.sql`
        already creates `updated_at`. db, api and web typecheck pass.
        - The bug dates from the commit that added the table (`ead64d4`). Drizzle's generated INSERT listed `created_at`
          twice and an UPDATE of `updatedAt` wrote `created_at` (generated SQL only; neither was run against a database).
          `apps/web` gets the fix only after it is deployed. Production data was not checked.
      - Test additions beyond the list: tests 1 and 2 assert more; test 4 puts only one user on B, so a wrong commit changes
        the row counts; tests 12 and 13 print diagnostics. In test 1, the zero-row checks on `verifications`, `job_leases`
        and `request_logs` prove nothing, because no test row is inserted into them.
      - Full suite, target 620 tests, 614 pass, 6 fail, 0 skipped:

        | Run | Pass / fail / skip | Compared with the Phase 5 log |
        |---|---|---|
        | 1 | 614 / 6 / 0 | Same 6 failures (test name, first error lines, actual/expected) |
        | 2 | 613 / 7 / 0 | Same 6, plus the `neon-fetch.test.ts` test below |
        | 3 | 614 / 6 / 0 | Same 6 failures |

        Those 6 also match the Phase 0 log on `morphic_test` the same way.
      - Run 2 note: `retry delays are spread out and never push a request past its budget` failed with `0 !== 1` (the
        server had counted no request). Both `neon-fetch` files are identical to commit `1fa7b09`. The test gives a request
        150 ms. In a scratch script with the real `createNeonFetch`, stalling the event loop for 300 ms gave `ETIMEDOUT` and
        0 hits in 20 of 20 tries; without the stall, 1 hit in 20 of 20. The test alone passed 20 of 20. A stall is the likely
        cause, but the run 2 log does not show it, and extra load from the new test file cannot be ruled out. The test was
        not changed.
      - Test 12 passed: `confirmedLsn` moved 113–202 ms after the 500-row insert started (5 runs). The test cannot show that
        those rows caused the move.
      - Open, check before H4: in every run, test 13 passed through `subscriber disconnected`, so the `stalled` branch has
        never run. On a periodic check `stalled` alerts at once, `disconnected` only after 3 failures in a row.
      - Open: no test clones an `abuse_cases` row (the table is empty in the mirror tests). KI-1 is still not fixed.
      - Open (old failures): the five payment tests get 503. The only 503 found in the code on that route is
        `payment_channel_not_configured`. The owner did not add `DUITKU_PRIMARY_PAYMENT_METHOD` to `.env.test`; whether
        adding it makes them pass has not been tested. `gateway.test.ts` P2-04 was not investigated.
- [x] Phase 7 — done 2026-11-30. Docs only; no tests, typecheck or database commands were run.
      - Done: added Section 4 (Indonesian) at the end of `docs/operations/HOW_TO_MIGRATE_N_SYNC_DB.md` and the one-line pointer at the
        top of Section 0. No old line was removed. Before this plan update, `git diff --stat` showed that file and `CLAUDE.md`
        (changed on this branch before this phase, not touched).
      - The `antislop:antislop-copywriting` skill was not available.
      - Deviation: H1 in the doc also lists the three `morphic_mirror_*_test` databases (see Phase 6). The doc leaves out the
        "verified" dates, checkboxes and reported versions, and says to migrate each test database instead of "24 of 24".
      - Added beyond the runbook, from the code: a short overview at the top of Section 4, and a line saying that the API logs
        `BLOCKED reason=...` / `FAIL kind=replication` while the CLIs print `[db-mirror] blocked reason=...`.
      - Follow-up requested by the owner (same day), outside the Phase 7 content list: the doc now has a different H4 rollback,
        the KI-1 warning at M4, and "If `pnpm db:migrate` fails" (4.8, linked from H2).
      - The doc's H4 rollback differs from Phase 8, which calls the running subscription harmless and drops it with
        `db:mirror-bootstrap`. By reading the code, `legacy` sync writes into the still-subscribed Local, which can make the
        apply worker fail on a duplicate key; the mirror health check is off in `legacy`; and `db:mirror-bootstrap` rebuilds
        the subscription. The doc detaches the subscription and drops the slot before `legacy` starts. The risk was not
        reproduced, and the manual SQL has not been run (the mirror tests' cleanup uses the same steps through
        `detachSubscription` and `dropSlotIfExists`).
      - Open: the Phase 8 H4 rollback line is unchanged.
      - Second follow-up (2026-12-09, owner approved): after a read-only look at the VPS (Debian shell, Postgres 18.7 in Termux),
        H2 and H4 in the doc gained three notes: `morphic_app` already owns the tables (so the `GRANT` step can be skipped),
        the Termux form of `DATABASE_URL_FALLBACK_ADMIN` and its keep-alive risk, and a rebuild of `apps/api/dist` before the
        restart (the VPS build dates from 2026-11-25). Not committed.
- [ ] Production setup: Phase 8 H2–H5
      - Session 2026-12-09/10 (owner ran or approved each step; recorded at the owner's request). H2, H3 and H4 done;
        H5 open. The Phase 8 checkboxes are unchanged.
      - H2: Postgres 18.7 client installed on the VPS Debian from PGDG (the Debian 12 client is 15.18 and `pg_dump` refused
        server 18.7). Encrypted backup `~/backups/morphic-20261209-1451.dump.gpg` was restored into `morphic_restore_test`
        (created by the Termux superuser, since `morphic_app` lacks CREATEDB); `db:parity --deep` gave MATCH, then the
        test DB was dropped. Local migrate and GRANT skipped (24 migrations already applied; `morphic_app` owns every table).
        The owner set `DATABASE_URL_FALLBACK_ADMIN` (Termux superuser) in `.env`; a read-only check showed that it and
        `DATABASE_URL_FALLBACK` both point to `127.0.0.1:5432/morphic`. Both Neon projects migrated; the cold project
        logged `dsar_requests already exists, skipping`, which means the table existed but its migration was not recorded.
        An unquoted URL first sent the cold migrate to the active project (`&` in the URL); the cold password went into
        shell history and the owner was advised to rotate it (not confirmed).
      - H3: before the bootstrap, a read-only row audit (stdin script, no file on the VPS) found that no financial row
        existed only on Local. Rows that existed only on Local (5 models, 6 packages, 4 model_provider_pool rows,
        1 API key, 1 admin_audit_log row, old request_logs) were deleted on Neon; the `legacy` sync only upserts, so it
        never removed them from Local. The owner approved losing them; they remain in the backup. Most rows that
        differed only differed in timestamp precision (the `legacy` sync truncates microseconds). Node timed out on
        the direct Neon endpoint
        (250 ms happy-eyeballs per address), so bootstrap and verify ran with
        `NODE_OPTIONS=--network-family-autoselection-attempt-timeout=3000`. Dry-run passed; bootstrap done
        (audit `2026-12-09T16-32-37-974Z-mirror-bootstrap-00da13.json`); `db:mirror-verify` MATCH; subscription
        enabled, 22 tables in state `r`.
      - H4: API rebuilt on the VPS (28 s, `dist/index.js` dated 2026-12-09). Log shows `engine=replication`,
        `failover=off` and `ok kind=replication trigger=boot lagBytes=0`; startup parity `CRITICAL driftedTables=4`
        (probably the four tables that are not mirrored; not checked per table). The QRIS test payment `e2a304d7` is `paid`
        on Local; `db:mirror-verify` MATCH while the API was running.
      - Open: H5 (0.25 CU and the switch schedule); the API runs in the foreground of an SSH session, not in tmux;
        streaming responses seemed to arrive all at once after the restart (cause not found; no change to the streaming
        code between the old and new build); payment receipt email fails with Resend 403 (`not authorized to send emails
        from morphic.cloud`); the Neon MCP in this environment is connected to another account, so logical replication
        on the cold project was not checked.

### 0.1 Report format (end of every session)

```
Phase: <number and name>
Files changed: <list of paths>
Commands run and results: <command → PASS/FAIL, with the last 20 lines of output on FAIL>
Deviations from the plan: <none | list with reason>
Open questions for the human: <none | list>
```

---

## 1. Global rules (apply to every phase)

### 1.1 Repository scope

| Path | Default access |
|---|---|
| `apps/web/**` | **READ ONLY. Never edit, create or delete anything here.** |
| `apps/api/**` | Read only, except in Phases 5 and 6 (see their Scope boxes) |
| `packages/db/**` | Read only, except the files a phase's Scope box lists |
| `packages/shared/**` | **READ ONLY** |
| `docs/**` | Read only, except in Phase 7 |
| `docs/superpowers/plans/**` | Read only, except updating the `Status:` line and Section 0.2 progress/summary of this plan **after** all phase work and Acceptance checks are done (other edits require explicit human instruction) |
| `docker-compose.yml` | **READ ONLY** (not used for tests in this plan) |
| `.env`, `.env.*` | **NEVER read, print, copy or edit.** They hold production secrets. `.env.*.example` files may be read. |
| `node_modules/**`, `pnpm-lock.yaml` | Never edit. Do not add or upgrade dependencies. |
| Anything else | Read only |

A phase's Scope box may narrow these rules further. It never widens them beyond what the box says.

### 1.2 Forbidden actions (every phase)

- Never connect to a production or Neon database. Only use `morphic_test` or databases named `morphic_*_test` on `localhost`/`127.0.0.1`.
  Before the first test run of a session, ask the human to confirm that `.env.test` `DATABASE_URL` names `morphic_test`
  (`grep '^DATABASE_URL' .env.test | sed -E 's#.*@##'`, run by the human). `test-guard.ts` checks only the host.
- Never run `pnpm db:migrate`, `pnpm db:seed`, `pnpm db:sync-*`, `pnpm db:mirror-*` or `pnpm db:switch-to-cold`
  unless the phase explicitly tells you to and names a `*_test` database URL.
- Never run `CREATE SUBSCRIPTION`, `CREATE PUBLICATION` or `pg_create_logical_replication_slot` by hand. Only the code from this plan, inside tests, may do that.
- Never run `drizzle-kit push`.
- Never `git commit`, `git push`, `git reset`, `git checkout -- <file>` or `git stash`. The human commits.
- Never delete or rename existing exported functions. Only add new exports (or add the `export` keyword where a phase says so).
- Never change `SYNC_PLAN` order or contents in `packages/db/src/sync-plan.ts`.
- Do not "improve" code outside the lines the phase tells you to change. No drive-by refactors, renames or reformatting.
- Code comments: write one only when it explains *why*. Never narrate what the next line does.

### 1.3 Commands you may always run

- `git status`, `git diff`, `git log --oneline -20`
- `pnpm --filter @morphic/db typecheck`
- `pnpm --filter @morphic/api typecheck`
- Reading files (`cat`, `sed -n`, `grep`, `rg`, `ls`)

### 1.4 No silent errors (every phase)

Every failure must be visible: either thrown, or logged with context and turned into a non-zero exit / a `tracker.fail` / a `tracker.block`.
- Never write an empty catch (`catch {}`, `.catch(() => {})`). Cleanup code that runs after a first error (ROLLBACK, `.end()`, `.close()`)
  must log its own failure with `warnCleanup(...)` from `mirror-shared.ts` and must not hide the first error.
- Never use a fallback value (`?? 0`, `?? ''`, `?? false`) for data that a decision depends on (row counts, hashes, LSNs, versions).
  If the value is missing, throw.
- Every CLI wraps its `main()` with `main().catch((err) => { console.error(<prefix> + sanitizeErrorForLog(err, 800)); process.exit(1); })`.
- A CLI that refuses, aborts or finds a mismatch exits with code 1, never 0. This includes the operator typing the wrong host at the confirmation prompt.
- A warning that lets the operation continue (for example "old slot not dropped") must be printed **and** written into the audit report `details`.

### 1.5 Stop conditions (every phase)

Stop and report if any of these happen:
- A file this plan says exists does not exist, or a function signature differs from what the plan quotes.
- Typecheck fails and the fix would need a change outside your Scope box.
- A test that passed in Phase 0's baseline now fails.
- You would need a new npm dependency.
- You are unsure whether an action is allowed. Ask; do not guess.

---

## 2. Verified facts about the current code (do not re-derive)

These were checked against the code on 2026-11-27 (commit `d1be774`).

| Fact | Where |
|---|---|
| `SYNC_PLAN` lists **all 26** tables in FK-safe order (parents first). It is the single source of truth for the table list. | `packages/db/src/sync-plan.ts` (moved from `sync.ts` in Phase 1; `sync.ts` re-exports it) |
| Every PK is `uuid` except `balances.user_id` (uuid) and `job_leases.job` (text). **Every table has a primary key** (required for replicating UPDATE/DELETE). **No serial/identity columns, so no sequences need resetting after COPY.** | `packages/db/src/schema.ts` |
| No table has a foreign key **pointing to** `request_logs`, `sessions`, `verifications` or `job_leases`. Leaving them empty never breaks a foreign key. | `schema.ts` |
| No generated columns exist. | `schema.ts` |
| `createDbHandle()` uses the Neon **HTTP** driver for Neon URLs and postgres-js for others. | `packages/db/src/index.ts:367` |
| `cli-migrate.ts` already connects to Neon with plain **postgres-js over TCP**, so TCP from the HP to Neon works. | `packages/db/src/cli-migrate.ts` |
| Drizzle migration history is in schema `drizzle` (`drizzle.__drizzle_migrations`), not `public`. This plan adds **no** migration. | `packages/db/drizzle/` |
| Drizzle `timestamp()` columns are read as JS `Date`, so today's sync cuts microseconds. | `deep-parity.ts:56` |
| `assertPrimaryNotBehind` and `readFreshness` are **exported** (since Phase 1; they were not at `d1be774`). | `sync.ts` |
| `startAudit({ operation, flags, sourceUrl, destinationUrl, details })` writes the audit chain. | `packages/db/src/audit-report.ts` |
| API sync wiring: `runExclusiveSync`, `createTargetedSyncQueue`, `scheduleTargetedSync`, `checkSyncOnWriteEnabled` in `apps/api/src/lib/db-sync/db-sync-queue.ts`; `runFallbackSyncJob(trigger, deps)` and `logStartupConfig` in `apps/api/src/lib/db-sync/db-failover-monitor.ts` (boot call at line ~302); periodic call in `apps/api/src/index.ts:128`. | `apps/api/src/lib/` |
| `dbSyncTracker.block(label, fields, err)` always logs `reason=primary-behind`. | `apps/api/src/lib/db-sync/db-sync-log.ts` |
| Integration tests use three local DBs `morphic_a_test`, `morphic_local_test`, `morphic_b_test` (derived from `.env.test` `DATABASE_URL`) and skip when they are missing. | `apps/api/test/lib/db-sync/db-switch.integration.test.ts` |
| Tests run against **native** Postgres in WSL (Ubuntu 24.04): cluster `16 main`, port 5432, data `/var/lib/postgresql/16/main`. It does not start automatically (WSL runs without systemd). Docker is not used. Whether role `morphic` and the `morphic_*_test` DBs exist is checked in H1. | `pg_lsclusters` |
| The API already queries the active DB **every 60 s** (`sweep-expired-reservations`, `duitku-stale-sweep`). Neon never scales to zero while the API runs, so a connected replication subscriber adds **no** compute hours. | `apps/api/src/index.ts` |

### 2.1 Library, Postgres and Neon facts (checked in the docs)

- postgres-js 3.4.9: `` await sql`copy … to stdout`.readable() `` returns a Node Readable; `` await sql`copy … from stdin`.writable() `` returns a Writable. Use `pipeline()` from `node:stream/promises`.
- postgres-js 3.4.9 sends every unknown URL query parameter (for example Neon's `channel_binding=require`) to the server as a startup setting
  (`node_modules/postgres/src/index.js:487`), and only implements `SCRAM-SHA-256` (`connection.js:709`). Neon's docs ("Connect to Neon securely")
  say some drivers fail when `channel_binding` is present. **Not proven here** whether Neon rejects it for postgres-js; `pgJsUrl()` removes it anyway.
- postgres-js treats `sslmode=require` as `rejectUnauthorized = false` (`connection.js:283`): no certificate check. With `sslmode=verify-full`
  Node's TLS verifies the certificate and hostname. Neon's docs recommend `verify-full` when channel binding is not used.
- The repo's `.env`, `.env.production` and `.env.development` each contain one URL with `channel_binding` (counted, not read).
  `cli-migrate.ts:98` passes the raw URL to `postgres()`; it is not changed by this plan (see Phase 8, "If `pnpm db:migrate` fails").
- Postgres docs: `pg_drop_replication_slot` raises an error while the slot is active. After `ALTER SUBSCRIPTION ... SET (slot_name = NONE)` and
  `DROP SUBSCRIPTION`, the publisher's walsender ends only when its connection closes, so the slot can still show `active = true` for a moment.
  An unfinished initial copy can also leave table-sync slots named `pg_<oid>_sync_<relid>_<sysid>` on the publisher, which keep reserving WAL.
- Neon docs ("Connect to Neon securely"): libpq accepts `channel_binding` only from version 13; older clients fail with `invalid connection option`. The subscription conninfo (used by Local's libpq) keeps it, so **Local must be Postgres 13+**.
- The boot sync runs inside `runLeased('db-fallback-sync', …)`, which skips the run if the lease was taken in the last 0.8 × interval (8 min by default).
- `tracker.ok()` resets the failure count and raises no failure alert, even at level `warn`; it sends a recovery alert only if a failure alert was sent before. Failure alerts come only from `tracker.fail()` and `tracker.block()`.
- postgres-js refuses a raw `BEGIN` on a pool with `max > 1`. **Every connection in this plan is opened with `max: 1`**, which makes raw `BEGIN`/`COMMIT` safe.
- Postgres: `ON DELETE RESTRICT` is never deferrable. This plan does not use `DEFERRABLE` anywhere.
- Postgres logical replication: copies INSERT/UPDATE/DELETE/TRUNCATE of the published tables in commit order. **Schema changes (DDL) are not replicated.** Sequences are not replicated (we have none).
- The subscriber's apply worker runs with `session_replication_role = replica`, so foreign-key checks and triggers do not fire on Local while it applies changes. Table order does not matter for replication.
- Neon (docs, "Logical replication in Neon"):
  - Must be enabled per project (Settings → Postgres → Logical replication). **This restarts all computes and cannot be undone.** Check with `SHOW wal_level;` → `logical`.
  - Subscribers must use the **direct** host (no `-pooler` in the hostname).
  - **Inactive replication slots are removed after about 40 hours.** If the HP is offline longer, a new bootstrap is needed.
  - Restoring a Neon branch deletes its replication slots.
  - Console-created roles (such as `neondb_owner`) have the `REPLICATION` privilege.
  - The docs page does not say whether the Free plan allows logical replication. Gate H0 checks this.
- Postgres: creating a subscription to a database **on the same server** hangs unless the slot is created first and the subscription uses `create_slot = false`. This plan **always** creates the slot first, so the same code works for Neon and for the local test server.

### 2.2 What changed versus the Gemini draft

| Draft said | Correct version (used in this plan) |
|---|---|
| Outbox triggers + delta sync for Neon → Local | Built-in Postgres **logical replication**. The draft rejected it because it keeps Neon awake, but Neon is already awake 24/7 because of the 60 s jobs. |
| "22 tables" | 26 tables in `SYNC_PLAN`. **22 are mirrored and copied**; 4 are deliberately excluded (see 3.1) |
| `TRUNCATE <tables> CASCADE` | `TRUNCATE` of all 26 tables **without** `CASCADE`, plus a coverage check that fails on any unknown table |
| `DEFERRABLE` FKs on `model_provider_pool` | Not needed: COPY runs in FK order, and replication does not check FKs on Local |
| "Cold Neon has no newer transactions than Local" | Row-based guard: cold's newest `credit_ledger` / `usage_records` row must not be newer than Local's |
| Table MD5 with `SET LOCAL TIME ZONE 'UTC'` | Also `DateStyle`, explicit column list, and `ORDER BY pk::text COLLATE "C"` (Local and Neon may sort text differently) |

---

## 3. Design summary

### 3.1 Tables

- **Mirrored and copied (22):** every `SYNC_PLAN` table except the 4 below.
- **Excluded (4): `request_logs`, `sessions`, `verifications`, `job_leases`.**
  They are never replicated and never copied. They are **always emptied** on the destination of a clone and on Local at bootstrap,
  so old login sessions from a previous month can never come back to life.
- Consequences the owner accepted: after every switch, every user must log in to the web again (API keys keep working),
  and `request_logs` history starts from zero on the new database. Older logs stay only on the previous Neon (until it is reused) and in backups.

### 3.2 Mirror (active Neon → Local): logical replication

- On the active Neon: publication `morphic_mirror` `FOR TABLE` the 22 tables, and a logical slot `morphic_mirror` (pgoutput).
- On Local: subscription `morphic_mirror` to that publication, using that slot (`create_slot = false`).
- Changes arrive within seconds. Nothing in the app writes or copies data for the mirror.
- The API's old sync jobs are switched off by `DB_SYNC_ENGINE=replication` and replaced with a **health check** that reads
  `pg_replication_slots` on the active Neon every `DB_SYNC_INTERVAL_MS`.
- Creating or dropping subscriptions on Local needs a superuser connection: `DATABASE_URL_FALLBACK_ADMIN` (HP `.env` only, CLI only).

### 3.3 Clone (Local → Cold Neon)

Source (Local): one `REPEATABLE READ READ ONLY` transaction. Destination (cold Neon): one transaction.
TRUNCATE all 26 tables, `COPY` the 22 mirrored tables in `SYNC_PLAN` order, compare a full hash of each of the 22 tables
plus the balance-vs-ledger check, then COMMIT (or ROLLBACK on any mismatch or on `--dry-run`).
After the commit, the Local subscription is moved from the old Neon to the cold Neon with `copy_data = false`.

### 3.4 Feature flag

`DB_SYNC_ENGINE=legacy|replication` (default `legacy`). The legacy code stays untouched and is the rollback path.

---

## Phase 0 — Preflight and baseline (read-only)

**Scope**
- READ: whole repo except `.env*` (`.env.*.example` allowed)
- WRITE: **nothing**
- RUN: typecheck commands, `pnpm --filter @morphic/api test`
- Precondition: the human has done Phase 8 step **H1** (native Postgres started, test role and DBs created and migrated).
  If tests fail to connect (`ECONNREFUSED` / `CONNECT_TIMEOUT` on 127.0.0.1:5432), stop and report "test Postgres is not running"; do not try to start it.

**Steps**
1. Confirm each row of Section 2 still holds. For `SYNC_PLAN`, count the entries:
   `awk '/SYNC_PLAN: readonly/,/^\];/' packages/db/src/sync-plan.ts | grep -c "tableName:"` → must print `26`.
2. Confirm `request_logs`, `sessions`, `verifications` and `job_leases` all appear in `SYNC_PLAN`.
3. Confirm no foreign key in `schema.ts` references those 4 tables:
   `grep -n "references(() => \(requestLogs\|sessions\|verifications\|jobLeases\)\." packages/db/src/schema.ts` → must print nothing.
4. Run `pnpm --filter @morphic/db typecheck` and `pnpm --filter @morphic/api typecheck`. Record the results.
5. Run `pnpm --filter @morphic/api test`. Record which tests pass, fail or skip. This is the **baseline**.

**Acceptance**: the report lists the baseline results and says "Section 2 verified" or names each mismatch.

**Stop condition**: any Section 2 fact is false → report it and stop.

---

## Phase 1 — Shared mirror helpers

**Scope**
- READ: `packages/db/**`
- WRITE: create `packages/db/src/mirror-shared.ts` and `packages/db/src/sync-plan.ts`; edit `packages/db/src/sync.ts` **only** to
  move `TableSyncSpec` and `SYNC_PLAN` to `sync-plan.ts` (importing and re-exporting both) and to add the word `export`
  before `async function readFreshness`, before `async function assertPrimaryNotBehind`, and before `interface FreshnessSnapshot`;
  edit `packages/db/src/index.ts` **only** to append one export line at the end
- FORBIDDEN: any other change to `sync.ts` or `index.ts`. `sync-plan.ts` must not import `index.ts` or `sync.ts`:
  `mirror-shared.ts` reads `SYNC_PLAN` while it loads, so that import cycle throws `Cannot access 'SYNC_PLAN' before initialization`.

**Steps**
1. Move `TableSyncSpec` and `SYNC_PLAN` unchanged from `sync.ts` to `sync-plan.ts`, then import and re-export both in `sync.ts`.
   Add `export` to exactly the three declarations named in Scope. Change nothing else.
2. Create `packages/db/src/mirror-shared.ts` with this content:

```ts
import { getTableColumns } from 'drizzle-orm';
import postgres, { type Sql } from 'postgres';
import { sanitizeErrorForLog } from './index.ts';
import { SYNC_PLAN } from './sync-plan.ts';

/** For cleanup after a first error: the cleanup failure is logged, the first error is still thrown by the caller. */
export const warnCleanup =
  (what: string) =>
  (err: unknown): void => {
    console.warn(`[db-mirror] cleanup failed (${what}): ${sanitizeErrorForLog(err)}`);
  };

/** Name of the publication, the replication slot and the subscription. */
export const MIRROR_NAME = 'morphic_mirror';

/** Never replicated, never copied, always emptied on a clone destination. */
export const MIRROR_EXCLUDED_TABLES: readonly string[] = ['request_logs', 'sessions', 'verifications', 'job_leases'];

export class MirrorBlockedError extends Error {
  readonly reason: string;

  constructor(reason: string, detail?: string) {
    super(`[db-mirror] blocked reason=${reason}${detail ? ` ${detail}` : ''}`);
    this.name = 'MirrorBlockedError';
    this.reason = reason;
  }
}

export interface MirrorTable {
  name: string;
  pkColumn: string;
  /** SQL column names in schema declaration order. Same order on every database. */
  columns: string[];
}

/** All 26 tables, FK order. */
export const ALL_TABLE_NAMES: readonly string[] = SYNC_PLAN.map((s) => s.tableName);

/** The 22 mirrored tables, FK order. */
export const MIRROR_TABLES: readonly MirrorTable[] = SYNC_PLAN.filter(
  (spec) => !MIRROR_EXCLUDED_TABLES.includes(spec.tableName),
).map((spec) => ({
  name: spec.tableName,
  pkColumn: spec.pkCol.name,
  columns: Object.values(getTableColumns(spec.table)).map((c) => c.name),
}));

// A typo in MIRROR_EXCLUDED_TABLES would silently mirror a table we meant to skip.
for (const t of MIRROR_EXCLUDED_TABLES) {
  if (!ALL_TABLE_NAMES.includes(t)) throw new Error(`[db-mirror] excluded table ${t} is not in SYNC_PLAN`);
}
if (MIRROR_TABLES.length !== ALL_TABLE_NAMES.length - MIRROR_EXCLUDED_TABLES.length) {
  throw new Error('[db-mirror] MIRROR_TABLES size does not match SYNC_PLAN minus excluded tables');
}

export const q = (ident: string): string => `"${ident.replace(/"/g, '""')}"`;

/** Replication and bulk COPY must use Neon's direct endpoint, not the pooler. Used as-is for the libpq subscription conninfo. */
export function directNeonUrl(url: string): string {
  const u = new URL(url);
  u.hostname = u.hostname.replace('-pooler.', '.');
  return u.toString();
}

/**
 * URL for postgres-js. postgres-js 3.4.9 sends unknown URL params (channel_binding) to the server as settings and
 * cannot do SCRAM-SHA-256-PLUS, so channel_binding is removed. Its sslmode=require skips certificate checks
 * (rejectUnauthorized=false), so Neon hosts get verify-full to keep man-in-the-middle protection.
 */
export function pgJsUrl(url: string): string {
  const u = new URL(directNeonUrl(url));
  u.searchParams.delete('channel_binding');
  if (u.hostname.endsWith('.neon.tech')) u.searchParams.set('sslmode', 'verify-full');
  return u.toString();
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** Identity of a database that survives pooler/direct and localhost/127.0.0.1 differences. Never contains credentials. */
export function mirrorSourceId(url: string): string {
  const u = new URL(url);
  const raw = u.hostname.toLowerCase();
  const host = LOOPBACK_HOSTS.has(raw) ? '127.0.0.1' : raw.replace('-pooler.', '.');
  return `${host}:${u.port || '5432'}${u.pathname}`;
}

/** max: 1 is required: postgres-js only allows raw BEGIN/COMMIT on a single-connection pool. */
export function openPg(url: string): Sql {
  return postgres(pgJsUrl(url), {
    max: 1,
    connect_timeout: 15,
    idle_timeout: 0,
    onnotice: () => {},
  });
}

/** Call inside a transaction. Makes text output identical on Local and Neon. */
export async function setStableOutput(sql: Sql): Promise<void> {
  await sql`set local timezone = 'UTC'`;
  await sql`set local datestyle = 'ISO, YMD'`;
  await sql`set local intervalstyle = 'postgres'`;
  await sql`set local bytea_output = 'hex'`;
}

export async function assertMinVersion(sql: Sql, label: string, minVersionNum: number): Promise<void> {
  const [row] = await sql<{ v: string }[]>`select current_setting('server_version_num') as v`;
  if (!row) throw new Error(`[db-mirror] ${label}: server_version_num returned no row`);
  if (Number(row.v) < minVersionNum) {
    throw new MirrorBlockedError('postgres-too-old', `${label} server_version_num=${row?.v} needs >= ${minVersionNum}`);
  }
}

/** Every public table must be in SYNC_PLAN, or a TRUNCATE/COPY could silently skip it. */
export async function assertTableCoverage(sql: Sql, label: string): Promise<void> {
  const rows = await sql<{ t: string }[]>`select tablename as t from pg_tables where schemaname = 'public'`;
  const present = new Set(rows.map((r) => r.t));
  const known = new Set(ALL_TABLE_NAMES);
  const unknown = [...present].filter((t) => !known.has(t));
  const missing = [...known].filter((t) => !present.has(t));
  if (unknown.length > 0) {
    throw new MirrorBlockedError('unknown-table', `${label}: ${unknown.join(',')} is not in SYNC_PLAN`);
  }
  if (missing.length > 0) {
    throw new MirrorBlockedError('missing-table', `${label}: ${missing.join(',')} (run pnpm db:migrate on it)`);
  }
}

export async function assertSameMigrations(a: Sql, b: Sql): Promise<void> {
  const read = async (sql: Sql) => {
    // A missing drizzle.__drizzle_migrations table throws here, which is intended.
    const [row] = await sql<{ n: string; h: string | null }[]>`
      select count(*)::text as n,
             (select hash from drizzle.__drizzle_migrations order by created_at desc, id desc limit 1) as h
      from drizzle.__drizzle_migrations`;
    return `${row?.n}:${row?.h}`;
  };
  const [ma, mb] = [await read(a), await read(b)];
  if (ma !== mb) throw new MirrorBlockedError('migration-mismatch', `source=${ma} destination=${mb}`);
}

/** COLLATE "C" so Local and Neon order rows the same way. */
export async function hashTable(sql: Sql, t: MirrorTable): Promise<{ rows: number; hash: string }> {
  const cols = t.columns.map(q).join(', ');
  const pk = q(t.pkColumn);
  const text =
    `SELECT count(*)::text AS n, ` +
    `md5(coalesce(string_agg(md5(ROW(${cols})::text), ',' ORDER BY ${pk}::text COLLATE "C"), '')) AS h ` +
    `FROM public.${q(t.name)}`;
  const rows = await sql.unsafe<{ n: string; h: string }[]>(text);
  const r = rows[0];
  if (!r || r.n == null || r.h == null) throw new Error(`[db-mirror] hash of ${t.name} returned no row`);
  return { rows: Number(r.n), hash: r.h };
}

/** Hash of per-user (balance - sum(balance ledger)) differences. Equal on both sides = same money state. */
export async function ledgerFingerprint(sql: Sql): Promise<string> {
  const [row] = await sql<{ h: string }[]>`
    select md5(coalesce(string_agg(x.user_id || ':' || x.diff, ',' order by x.user_id collate "C"), '')) as h
    from (
      select coalesce(b.user_id, l.user_id)::text as user_id,
             (coalesce(b.credits, 0) - coalesce(l.total, 0))::text as diff
      from public.balances b
      full outer join (
        select user_id, sum(amount) as total from public.credit_ledger
        where source_type = 'balance' group by user_id
      ) l on l.user_id = b.user_id
      where coalesce(b.credits, 0) <> coalesce(l.total, 0)
    ) x`;
  if (!row || row.h == null) throw new Error('[db-mirror] ledger fingerprint returned no row');
  return row.h;
}
```

3. Append to the end of `packages/db/src/index.ts`:
   ```ts
   export * from './mirror-shared.ts';
   ```

**Acceptance**
- `pnpm --filter @morphic/db typecheck` passes.
- `pnpm --filter @morphic/api typecheck` passes.
- `TableSyncSpec` and `SYNC_PLAN` in `sync-plan.ts` are identical to the original block, `sync.ts` still exports both,
  and the only other changes in `sync.ts` are the three added `export` words plus the new import and re-export lines.

**If typecheck fails** on `sql.unsafe<...>` generics, remove the generic and cast the result
(`as unknown as { n: string; h: string }[]`). Do not change anything else.

---

## Phase 2 — Clone and compare (`db-clone.ts`)

**Scope**
- READ: `packages/db/**`
- WRITE: create `packages/db/src/db-clone.ts`; append one export line to `packages/db/src/index.ts`

**Steps**
1. Create `packages/db/src/db-clone.ts`:

```ts
import { pipeline } from 'node:stream/promises';
import {
  ALL_TABLE_NAMES,
  MIRROR_TABLES,
  warnCleanup,
  MirrorBlockedError,
  assertSameMigrations,
  assertTableCoverage,
  hashTable,
  ledgerFingerprint,
  mirrorSourceId,
  openPg,
  q,
  setStableOutput,
} from './mirror-shared.ts';

export interface TableCompare {
  tableName: string;
  sourceRows: number;
  destinationRows: number;
  matches: boolean;
}

export interface CloneReport {
  tables: TableCompare[];
  ledgerMatches: boolean;
  committed: boolean;
}

export interface CloneOptions {
  sourceUrl: string;
  destinationUrl: string;
  dryRun?: boolean;
  log?: (line: string) => void;
}

/**
 * Replaces every row of the destination with the source's 22 mirrored tables and empties the 4 excluded ones,
 * in one destination transaction. Any failure or mismatch rolls back and leaves the destination untouched.
 */
export async function cloneDatabase(o: CloneOptions): Promise<CloneReport> {
  if (mirrorSourceId(o.sourceUrl) === mirrorSourceId(o.destinationUrl)) {
    throw new Error('[db-clone] source and destination are the same database');
  }
  const log = o.log ?? (() => {});
  const src = openPg(o.sourceUrl);
  const dst = openPg(o.destinationUrl);
  let srcOpen = false;
  let dstOpen = false;
  try {
    await assertTableCoverage(src, 'source');
    await assertTableCoverage(dst, 'destination');
    await assertSameMigrations(src, dst);

    await src`begin isolation level repeatable read read only`;
    srcOpen = true;
    await setStableOutput(src);

    await dst`begin`;
    dstOpen = true;
    await setStableOutput(dst);
    // No CASCADE: a table missing from this list must fail loudly, never be wiped silently.
    await dst.unsafe(`TRUNCATE ${ALL_TABLE_NAMES.map((n) => `public.${q(n)}`).join(', ')}`);

    for (const t of MIRROR_TABLES) {
      const cols = t.columns.map(q).join(', ');
      const reader = await src.unsafe(`COPY public.${q(t.name)} (${cols}) TO STDOUT`).readable();
      const writer = await dst.unsafe(`COPY public.${q(t.name)} (${cols}) FROM STDIN`).writable();
      await pipeline(reader, writer);
      log(`[db-clone] copied ${t.name}`);
    }

    const tables: TableCompare[] = [];
    for (const t of MIRROR_TABLES) {
      const a = await hashTable(src, t);
      const b = await hashTable(dst, t);
      tables.push({ tableName: t.name, sourceRows: a.rows, destinationRows: b.rows, matches: a.rows === b.rows && a.hash === b.hash });
    }
    const ledgerMatches = (await ledgerFingerprint(src)) === (await ledgerFingerprint(dst));
    const bad = tables.filter((t) => !t.matches);
    if (bad.length > 0 || !ledgerMatches) {
      throw new MirrorBlockedError(
        'clone-verify-failed',
        `tables=${bad.map((t) => t.tableName).join(',') || '-'} ledgerMatches=${ledgerMatches}`,
      );
    }

    if (o.dryRun) {
      await dst`rollback`;
    } else {
      await dst`commit`;
    }
    dstOpen = false;
    await src`commit`;
    srcOpen = false;
    return { tables, ledgerMatches, committed: !o.dryRun };
  } catch (err) {
    if (dstOpen) await dst`rollback`.catch(warnCleanup('clone destination rollback'));
    if (srcOpen) await src`rollback`.catch(warnCleanup('clone source rollback'));
    throw err;
  } finally {
    await Promise.all([
      src.end({ timeout: 5 }).catch(warnCleanup('clone source close')),
      dst.end({ timeout: 5 }).catch(warnCleanup('clone destination close')),
    ]);
  }
}

/** Read-only comparison of the 22 mirrored tables. Each side is read from one consistent snapshot. */
export async function compareDatabases(aUrl: string, bUrl: string): Promise<{ matches: boolean; tables: TableCompare[]; ledgerMatches: boolean }> {
  const a = openPg(aUrl);
  const b = openPg(bUrl);
  try {
    await assertTableCoverage(a, 'a');
    await assertTableCoverage(b, 'b');
    await a`begin isolation level repeatable read read only`;
    await b`begin isolation level repeatable read read only`;
    await setStableOutput(a);
    await setStableOutput(b);
    const tables: TableCompare[] = [];
    for (const t of MIRROR_TABLES) {
      const x = await hashTable(a, t);
      const y = await hashTable(b, t);
      tables.push({ tableName: t.name, sourceRows: x.rows, destinationRows: y.rows, matches: x.rows === y.rows && x.hash === y.hash });
    }
    const ledgerMatches = (await ledgerFingerprint(a)) === (await ledgerFingerprint(b));
    await a`commit`;
    await b`commit`;
    return { matches: tables.every((t) => t.matches) && ledgerMatches, tables, ledgerMatches };
  } finally {
    await Promise.all([
      a.end({ timeout: 5 }).catch(warnCleanup('compare close a')),
      b.end({ timeout: 5 }).catch(warnCleanup('compare close b')),
    ]);
  }
}

/** Replication is asynchronous: retry until both sides match or attempts run out. */
export async function waitUntilMatch(
  aUrl: string,
  bUrl: string,
  opts: { attempts?: number; delayMs?: number } = {},
): Promise<{ matches: boolean; tables: TableCompare[]; ledgerMatches: boolean }> {
  const attempts = opts.attempts ?? 12;
  const delayMs = opts.delayMs ?? 5000;
  let last = await compareDatabases(aUrl, bUrl);
  for (let i = 1; i < attempts && !last.matches; i++) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    last = await compareDatabases(aUrl, bUrl);
  }
  return last;
}
```

2. Append to `packages/db/src/index.ts`: `export * from './db-clone.ts';`

**Acceptance**: both typecheck commands pass.

**If typecheck fails** on `.readable()` / `.writable()` after `unsafe(...)`: cast the pending query,
for example `(src.unsafe(text) as any).readable()`, and add the comment
`// postgres-js types omit readable/writable on unsafe()`. Do not change the SQL.

### Known issue KI-1: `cloneDatabase` can throw after cold is already committed

**Decision (owner, 2026-11-29): not fixed; the code follows this plan.** Agents must not apply the fix below unless the
human explicitly asks. Found by reading the code; it has not been reproduced in a test.

**Cause.** The success path commits the destination first, then the source:

```ts
await dst`commit`;     // live run: cold now holds the new data, permanently
dstOpen = false;
await src`commit`;     // if this throws, the catch block cannot undo the destination commit
srcOpen = false;
```

If `src commit` throws (for example the connection to Local drops right there), `cloneDatabase` throws although the copy
was verified and committed. The function's comment ("Any failure or mismatch rolls back and leaves the destination
untouched") is wrong for this one case. In a dry run the destination is already rolled back, so only the report is wrong.

**Effect on `db:switch-to-cold` (4.4, live run).** The error arrives at step 6:

| Item | State |
|---|---|
| Cold Neon | Full, verified copy of Local |
| Audit report | `failed` (misleading) |
| Local subscription and old active slot | Unchanged, because step 7 never ran |
| `NEXT (manual)` steps | Not printed |

The output does not say whether the error happened before or after the destination commit.
**Do not assume that a failed switch left cold untouched.**

**Recovery with the current code.** Keep maintenance on, the API stopped and the URLs unchanged. Fix the Local connection,
then run `pnpm db:switch-to-cold` again. By the code in this plan this is safe: Local has not changed, the freshness guard
(4.4 step 2) rejects cold only when its newest rows are **later** than Local's (equal rows pass), and the clone truncates
cold before it copies. No data loss follows from this issue as long as the URLs are swapped only after `NEXT (manual)` is printed.

**How to fix it later.** The source transaction is read-only, so once the destination outcome is final, a failed
`src commit` loses no data. Turn it into a recorded warning (rule 1.4: printed **and** written into audit `details`).

1. `packages/db/src/db-clone.ts`
   - Add `warnings: string[];` to `CloneReport`.
   - Add `import { sanitizeErrorForLog } from './index.ts';`.
   - Replace everything from `await src`` `commit`` ` through the `return` of the success path with:
     ```ts
     // The destination outcome is already final here, and the source transaction is read-only.
     const warnings: string[] = [];
     try {
       await src`commit`;
     } catch (err) {
       console.warn(`[db-clone] source commit failed after the destination finished: ${sanitizeErrorForLog(err)}`);
       warnings.push(`source-commit-failed: ${err instanceof Error ? err.name : 'unknown'}`);
     }
     srcOpen = false;
     return { tables, ledgerMatches, committed: !o.dryRun, warnings };
     ```
     Leave `dstOpen = false;` above it. Do not swap the two commits and do not touch the `catch` or `finally` blocks.
   - Change the function comment to say that a failure **before the destination commit** rolls back.
2. `packages/db/src/cli-switch-to-cold.ts` (created in Phase 4; if it does not exist yet, change 4.4 steps 6 and 10 instead):
   put `report.warnings` into the `details` of `audit.finish` in both the dry-run exit and the final `succeeded` call.
   If a later step fails, put them into the `failed` call too. A warning alone does not stop the run: step 7 continues.
3. `apps/api/test/lib/db-sync/db-mirror.integration.test.ts` (Phase 6): the existing tests need no change. To test the fix, add an
   option such as `beforeSourceCommit?: () => Promise<void>` to `CloneOptions`, call it just before `src commit`, and use it to
   end the source backend with `pg_terminate_backend`. Expect: the call resolves, `committed === true`, `warnings.length === 1`,
   and the destination matches the source. Compare after the call, on new connections. Update the test count in Phase 6 Acceptance.
4. This section: mark KI-1 as fixed.

No migration, environment variable, blocked reason (Section 11) or `apps/web` change is needed.

**What this fix does not cover.** A switch can still end as `failed` with cold already committed when:
- the connection to cold drops during `dst commit` itself, so the client cannot know whether the server applied it;
- any later step (4.4 step 7 onward) throws, for example Local is still unreachable at `detachSubscription`.

---

## Phase 3 — Replication control (`mirror-replication.ts`)

**Scope**
- READ: `packages/db/**`
- WRITE: create `packages/db/src/mirror-replication.ts`; append one export line to `packages/db/src/index.ts`

**Steps**
1. Create `packages/db/src/mirror-replication.ts`:

```ts
import { sql as dsql } from 'drizzle-orm';
import type { Sql } from 'postgres';
import { createDbHandle, extractExecuteRows, getConnectionString } from './index.ts';
import { MIRROR_NAME, MIRROR_TABLES, MirrorBlockedError, directNeonUrl, q, warnCleanup } from './mirror-shared.ts';

const NAME_RE = /^[a-z_][a-z0-9_]{0,62}$/;

function checkName(name: string): string {
  if (!NAME_RE.test(name)) throw new Error(`[db-mirror] invalid replication object name: ${name}`);
  return name;
}

/** Source side (the active or soon-to-be-active Neon). */
export async function assertLogicalWal(source: Sql, label: string): Promise<void> {
  const [r] = await source<{ w: string }[]>`select current_setting('wal_level') as w`;
  if (r?.w !== 'logical') {
    throw new MirrorBlockedError('wal-level-not-logical', `${label}: enable logical replication in the Neon console (Settings > Postgres)`);
  }
}

/** Source side. Creates the publication, or resets its table list to exactly the 22 mirrored tables. */
export async function ensurePublication(source: Sql, name = MIRROR_NAME): Promise<void> {
  checkName(name);
  const list = MIRROR_TABLES.map((t) => `public.${q(t.name)}`).join(', ');
  const [row] = await source<{ n: number }[]>`select count(*)::int as n from pg_publication where pubname = ${name}`;
  if (row!.n === 0) {
    await source.unsafe(`CREATE PUBLICATION ${q(name)} FOR TABLE ${list}`);
  } else {
    await source.unsafe(`ALTER PUBLICATION ${q(name)} SET TABLE ${list}`);
  }
}

/**
 * Source side. Refuses to drop a slot a subscriber is still using.
 * Right after detachSubscription the publisher's walsender may not have exited yet, so `active` is polled
 * for up to activeWaitMs before giving up.
 */
export async function dropSlotIfExists(
  source: Sql,
  slot = MIRROR_NAME,
  activeWaitMs = 10_000,
): Promise<'dropped' | 'absent'> {
  checkName(slot);
  const deadline = Date.now() + activeWaitMs;
  while (true) {
    const [s] = await source<{ active: boolean }[]>`select active from pg_replication_slots where slot_name = ${slot}`;
    if (!s) return 'absent';
    if (!s.active) break;
    if (Date.now() >= deadline) throw new MirrorBlockedError('slot-in-use', `slot ${slot} is still used by a subscriber`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  await source`select pg_drop_replication_slot(${slot})`;
  return 'dropped';
}

/**
 * Source side. An interrupted initial copy leaves table-sync slots (pg_<oid>_sync_<relid>_<sysid>) that keep reserving WAL.
 * Only inactive ones are dropped. Returns how many were dropped.
 */
export async function dropOrphanSyncSlots(source: Sql): Promise<number> {
  const rows = await source<{ slot_name: string }[]>`
    select slot_name from pg_replication_slots
    where slot_type = 'logical' and not active and slot_name ~ '^pg_[0-9]+_sync_[0-9]+_[0-9]+$'`;
  for (const r of rows) await source`select pg_drop_replication_slot(${r.slot_name})`;
  return rows.length;
}

/** Source side. Created before the subscription so the same code works on Neon and on one local test server. */
export async function createSlot(source: Sql, slot = MIRROR_NAME): Promise<void> {
  checkName(slot);
  await source`select pg_create_logical_replication_slot(${slot}, 'pgoutput')`;
}

/** Local side, superuser connection. Leaves the remote slot alone, so it works even when the old source is unreachable. */
export async function detachSubscription(localAdmin: Sql, name = MIRROR_NAME): Promise<'dropped' | 'absent'> {
  checkName(name);
  const [row] = await localAdmin<{ n: number }[]>`select count(*)::int as n from pg_subscription where subname = ${name}`;
  if (row!.n === 0) return 'absent';
  await localAdmin.unsafe(`ALTER SUBSCRIPTION ${q(name)} DISABLE`);
  await localAdmin.unsafe(`ALTER SUBSCRIPTION ${q(name)} SET (slot_name = NONE)`);
  await localAdmin.unsafe(`DROP SUBSCRIPTION ${q(name)}`);
  return 'dropped';
}

/** Local side, superuser connection. The slot must already exist on the source (createSlot). */
export async function createSubscription(
  localAdmin: Sql,
  sourceUrl: string,
  copyData: boolean,
  name = MIRROR_NAME,
): Promise<void> {
  checkName(name);
  const conn = directNeonUrl(sourceUrl).replace(/'/g, "''");
  await localAdmin.unsafe(
    `CREATE SUBSCRIPTION ${q(name)} CONNECTION '${conn}' PUBLICATION ${q(name)} ` +
      `WITH (create_slot = false, slot_name = '${name}', copy_data = ${copyData ? 'true' : 'false'}, enabled = true)`,
  );
}

/** Local side. Waits until every table of the subscription finished its initial copy. */
export async function waitForInitialSync(localAdmin: Sql, timeoutMs = 10 * 60_000, name = MIRROR_NAME): Promise<void> {
  checkName(name);
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const [r] = await localAdmin<{ pending: number; total: number }[]>`
      select count(*) filter (where r.srsubstate not in ('r', 's'))::int as pending, count(*)::int as total
      from pg_subscription_rel r
      join pg_subscription s on s.oid = r.srsubid
      where s.subname = ${name}`;
    if (r!.total === MIRROR_TABLES.length && r!.pending === 0) return;
    if (Date.now() > deadline) {
      throw new MirrorBlockedError('initial-sync-timeout', `pending=${r!.pending} total=${r!.total}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

export interface MirrorStatus {
  slotExists: boolean;
  active: boolean;
  /** Bytes of WAL the subscriber has not confirmed yet. null = the slot has no confirmed position (treated as unhealthy). */
  lagBytes: number | null;
  /** confirmed_flush_lsn as text, null when unknown. Used to detect a stalled subscriber between two checks. */
  confirmedLsn: string | null;
}

/** Read-only check on the source. Used by the API health job; works through the Neon HTTP driver. */
export async function checkMirrorStatus(sourceUrl: string = getConnectionString(), slot = MIRROR_NAME): Promise<MirrorStatus> {
  checkName(slot);
  const h = createDbHandle(sourceUrl, { max: 1 });
  try {
    const rows = extractExecuteRows<{ active: boolean; lag: string | null; confirmed: string | null }>(
      await h.db.execute(dsql`
        select active,
               confirmed_flush_lsn::text as confirmed,
               pg_wal_lsn_diff(pg_current_wal_lsn(), confirmed_flush_lsn)::bigint::text as lag
        from pg_replication_slots
        where slot_name = ${slot}`),
    );
    const r = rows[0];
    if (!r) return { slotExists: false, active: false, lagBytes: null, confirmedLsn: null };
    return {
      slotExists: true,
      active: r.active === true,
      lagBytes: r.lag === null ? null : Number(r.lag),
      confirmedLsn: r.confirmed,
    };
  } finally {
    await h.close().catch(warnCleanup('mirror status close'));
  }
}
```

2. Append to `packages/db/src/index.ts`: `export * from './mirror-replication.ts';`

**Rules for this file (do not "fix" these)**
- `detachSubscription` sets `slot_name = NONE` before dropping, so it never needs the old Neon to be reachable.
  The old Neon's slot is dropped separately (or Neon removes it after about 40 hours).
- `createSubscription` always uses `create_slot = false`.

**Acceptance**: both typecheck commands pass.

---

## Phase 4 — CLIs and package scripts

**Scope**
- READ: `packages/db/**`, root `package.json`
- WRITE: create `packages/db/src/cli-mirror-bootstrap.ts`, `packages/db/src/cli-mirror-verify.ts`,
  `packages/db/src/cli-switch-to-cold.ts`; edit the `scripts` block of `packages/db/package.json`
  and of the root `package.json` (add lines only)
- FORBIDDEN: editing existing CLIs

### 4.1 Common CLI skeleton (copy these patterns exactly)

Every new CLI must:
1. Load the root `.env` the same way `cli-migrate.ts` does (copy its `dns`, `setDefaultAutoSelectFamilyAttemptTimeout`,
   `__dirname`, `rootEnvPath`, `config({ path: rootEnvPath })` block).
2. Parse flags with `parseArgs({ strict: true, allowPositionals: false })`, and strip a leading `--`, as in `cli-migrate.ts`.
3. Support `-h/--help` printing a `USAGE` string.
4. Never print a full connection URL. Print hosts with `safeHostLabel(url)` (from `./parity.ts`).
5. For confirmation, copy the `askConfirmation(prompt, expected)` function from `cli-sync-to-primary.ts`
   into the new file (do not import it; it is not exported). For a **live** run (not `--dry-run`) without a TTY and without `--yes`, exit 1.
   A `--dry-run` never asks and never needs a TTY (same rule as `cli-sync-to-primary.ts:102`: `if (!dryRun && !skipConfirm && ...)`).
6. Write an audit report with `startAudit` before any write, and call `finish('succeeded' | 'failed', {...})`.
   Never put credentials, emails or row contents in `details`.
7. Close every `openPg` connection in a `finally` with `.end({ timeout: 5 })`. `openPg` sets `idle_timeout: 0`, so an
   unclosed connection keeps the process alive forever. **Never pass `openPg(...)` inline as an argument**; always assign it
   to a variable first so it can be closed. Close every `createDbHandle(...)` with `.close()` in a `finally` too.
8. End with `process.exitCode = 1` on failure. Print errors through `sanitizeErrorForLog(err)`.

Env vars read by these CLIs:
- `DATABASE_URL`: the active Neon.
- `DATABASE_URL_FALLBACK`: Local, app role (used for reads and hash comparisons).
- `DATABASE_URL_FALLBACK_ADMIN`: Local, superuser (used only for subscription commands and the bootstrap TRUNCATE).
- `DATABASE_URL_COLD`: the Neon to switch to (switch CLI only).

### 4.2 `cli-mirror-verify.ts` → `pnpm db:mirror-verify`

- Flags: `--help`, `--json`.
- Print `checkMirrorStatus(getConnectionString())` as `slot=<exists|missing> active=<true|false> lagBytes=<n|unknown>`.
- If `getFallbackConnectionString()` returns null, print `DATABASE_URL_FALLBACK is not configured` and exit 1 (before any connection).
- Then `compareDatabases(getConnectionString(), localUrl)`.
  Print one line per table: `<table padded to 22> source=<n> mirror=<n> MATCH|DIFF`, then `ledger MATCH|DIFF`,
  then `Verdict: MATCH` or `Verdict: DIFFERENT`.
- Print this note before the verdict: `Note: while the API is running, DIFF on busy tables can be replication delay. Re-run, or stop the API for an exact check.`
- Exit 1 when the slot is missing, inactive, `lagBytes` is unknown (null), or the verdict is DIFFERENT.
- Read-only: no audit report.

### 4.3 `cli-mirror-bootstrap.ts` → `pnpm db:mirror-bootstrap`

Flags: `--dry-run`, `--yes`, `--allow-behind`, `--help`.
Use: first setup, after the HP was offline more than ~40 hours, after a Neon branch restore, or to roll back a switch.

Order of operations:
1. Read `activeUrl = getConnectionString()`, `localUrl = getFallbackConnectionString()`, `adminUrl = process.env.DATABASE_URL_FALLBACK_ADMIN`.
   Exit 1 if any is missing. Exit 1 if `mirrorSourceId(localUrl) !== mirrorSourceId(adminUrl)` (both must be the same Local database).
   Exit 1 if `mirrorSourceId(activeUrl) === mirrorSourceId(localUrl)`.
2. Unless `--allow-behind`: build `createDbHandle` for active and Local, call `assertPrimaryNotBehind(activeHandle, localHandle)`,
   close both. On `PrimaryBehindError`, print its reasons and exit 1.
3. `source = openPg(activeUrl)`, `admin = openPg(adminUrl)`. Run: `assertLogicalWal(source, 'active')`,
   `assertMinVersion(admin, 'local', 130000)`, `assertTableCoverage(source, 'active')`, `assertTableCoverage(admin, 'local')`,
   `assertSameMigrations(source, admin)`.
4. Print: `This EMPTIES all 26 tables on Local <safeHostLabel(localUrl)> and re-copies 22 of them from <safeHostLabel(activeUrl)>.`
5. If `--dry-run`: print `dry run: checks passed, nothing changed` and exit 0.
6. Unless `--yes`: the operator types the Local host (`new URL(localUrl).hostname`).
7. `startAudit({ operation: 'mirror-bootstrap', flags: { allowBehind }, sourceUrl: activeUrl, destinationUrl: localUrl })`.
8. In this exact order:
   1. `detachSubscription(admin)`
   2. `dropSlotIfExists(source)`, then `dropOrphanSyncSlots(source)`
   3. `ensurePublication(source)`
   4. `createSlot(source)` (before the TRUNCATE, so Local is never emptied when Neon refuses the slot)
   5. `` admin.unsafe(`TRUNCATE ${ALL_TABLE_NAMES.map((n) => `public.${q(n)}`).join(', ')}`) ``
   6. `createSubscription(admin, activeUrl, true)`
   7. `waitForInitialSync(admin)`
9. `waitUntilMatch(activeUrl, localUrl)`. If it does not match, print the DIFF tables and exit 1 with
   `initial copy finished but databases differ; is the API stopped?` (the subscription stays in place).
10. `audit.finish('succeeded', { tables: <name→rows map> })`; on any error `audit.finish('failed', { error: err.name })` and rethrow.

### 4.4 `cli-switch-to-cold.ts` → `pnpm db:switch-to-cold`

Flags: `--prepare`, `--dry-run`, `--yes`, `--skip-source-check`, `--help`.

Static guards (before any connection), exit 1 on failure:
- `DATABASE_URL`, `DATABASE_URL_FALLBACK`, `DATABASE_URL_FALLBACK_ADMIN`, `DATABASE_URL_COLD` all set.
- `mirrorSourceId` of active, Local and cold are pairwise different; Local and admin are the same database.

**`--prepare` mode** (site still live; changes only cold's schema and replication setup, no data):
1. Apply migrations to cold: copy the `migrate(drizzle(client), { migrationsFolder })` block from `cli-migrate.ts`,
   using `const client = openPg(coldUrl)` (direct host, `channel_binding` removed; never the raw `coldUrl`, which may be a `-pooler` URL),
   and close it in a `finally`.
2. `cold = openPg(coldUrl)`: `assertLogicalWal(cold, 'cold')`, `ensurePublication(cold)`, `dropSlotIfExists(cold)`, `dropOrphanSyncSlots(cold)`.
3. Print `checkMirrorStatus(activeUrl)` (the current mirror must be `active=true`).
4. Exit 0.

**Main mode** (maintenance ON, API stopped):
1. Unless `--skip-source-check`: `waitUntilMatch(activeUrl, localUrl)`. If it does not match, print the DIFF tables and exit 1
   ("Local is not an exact copy yet: is the API stopped and maintenance on?"). If the active database is unreachable,
   exit 1 and tell the operator `--skip-source-check` exists and that using it is recorded in the audit report.
2. Freshness guard: `const coldH = createDbHandle(coldUrl)`, `const localH = createDbHandle(localUrl)`; compare
   `readFreshness(coldH)` with `readFreshness(localH)`; close both handles in a `finally`. If cold's `ledgerLatestMs > local.ledgerLatestMs` or cold's `usageLatestMs > local.usageLatestMs`, exit 1:
   "cold database has newer money/usage rows than Local; it may be the live database".
3. `cold = openPg(coldUrl)`: `assertLogicalWal(cold, 'cold')`.
4. Unless `--dry-run` or `--yes`: operator types the cold host (`new URL(coldUrl).hostname`).
5. `startAudit({ operation: 'switch-to-cold', flags: { dryRun, skipSourceCheck }, sourceUrl: localUrl, destinationUrl: coldUrl })`.
6. `cloneDatabase({ sourceUrl: localUrl, destinationUrl: coldUrl, dryRun, log: console.log })`.
   If `--dry-run`: print the report, finish the audit, exit 0. **Nothing below runs in a dry run.**
   See **KI-1** (end of Phase 2): an error from this call does not prove that cold is untouched. Implement this step as written.
7. Move the mirror, in this exact order:
   1. `detachSubscription(admin)`
   2. `const oldActive = openPg(activeUrl)`; try `dropSlotIfExists(oldActive)` then `dropOrphanSyncSlots(oldActive)`; on error, only warn
      `old slot not dropped; Neon removes it after ~40 h`; always `oldActive.end({ timeout: 5 })` in a `finally`.
   3. `ensurePublication(cold)`
   4. `dropSlotIfExists(cold)`, then `dropOrphanSyncSlots(cold)`
   5. `createSlot(cold)`
   6. `createSubscription(admin, coldUrl, false)`
8. Poll `checkMirrorStatus(coldUrl)` every 2 s for up to 60 s until `active === true`. If it never becomes active, warn
   (do not fail): `subscription created but not connected yet; check pnpm db:mirror-verify after the swap`.
9. Print the next steps verbatim:
   ```
   NEXT (manual):
   1. HP .env: DATABASE_URL=<cold URL>, DATABASE_URL_COLD=<old active URL>
   2. Vercel: DATABASE_URL=<cold URL>, redeploy (maintenance still on)
   3. Start the API. Expect "[db-sync] ok kind=replication" in the log.
   4. pnpm db:mirror-verify  -> must print Verdict: MATCH
   5. Turn maintenance off. Every user must log in to the web again (sessions are not copied).
   ```
10. `audit.finish(...)` as in 4.3.

### 4.5 Package scripts

In `packages/db/package.json` → `scripts`, add:
```json
"mirror-bootstrap": "tsx src/cli-mirror-bootstrap.ts",
"mirror-verify": "tsx src/cli-mirror-verify.ts",
"switch-to-cold": "tsx src/cli-switch-to-cold.ts",
```
In the root `package.json` → `scripts`, add:
```json
"db:mirror-bootstrap": "pnpm --filter @morphic/db mirror-bootstrap",
"db:mirror-verify": "pnpm --filter @morphic/db mirror-verify",
"db:switch-to-cold": "pnpm --filter @morphic/db switch-to-cold",
```

**Acceptance**
- `pnpm --filter @morphic/db typecheck` passes.
- `pnpm db:mirror-verify -- --help`, `pnpm db:mirror-bootstrap -- --help` and `pnpm db:switch-to-cold -- --help` each print usage and exit 0.
- `pnpm db:mirror-bootstrap -- --bogus` exits 1 with an "Unknown option" message.
- Do **not** run any of them without `--help`.

---

## Phase 5 — API wiring behind `DB_SYNC_ENGINE`

**Scope**
- READ: `apps/api/**`, `packages/db/**`
- WRITE: create `apps/api/src/lib/db-sync/sync-engine.ts` and `apps/api/src/lib/db-sync/db-mirror-monitor.ts`;
  edit `apps/api/src/lib/db-sync/db-sync-queue.ts`, `apps/api/src/lib/db-sync/db-failover-monitor.ts`, `apps/api/src/lib/db-sync/db-sync-log.ts`
  only in the places listed below
- FORBIDDEN: `apps/web/**`; `apps/api/src/index.ts`; route handlers; any other file

**Steps**
1. Create `apps/api/src/lib/db-sync/sync-engine.ts` (no imports, so it cannot create an import cycle):
   ```ts
   export type SyncEngine = 'legacy' | 'replication';

   export function syncEngine(env: NodeJS.ProcessEnv = process.env): SyncEngine {
     return env.DB_SYNC_ENGINE === 'replication' ? 'replication' : 'legacy';
   }
   ```
2. `db-sync-log.ts`: change the `block` function so the reason is not hard-coded.
   - Signature becomes `function block(label: string, fields: Record<string, KvValue>, err: unknown, reason = 'primary-behind'): void`.
   - Log line: replace `reason=primary-behind` with `reason=${reason}`.
   - Alert text: keep the current message when `reason === 'primary-behind'`. Otherwise send
     `` `🚨 [DB SYNC] Mirror ke Postgres lokal bermasalah (${reason}). Lihat log [db-sync] BLOCKED.` ``
     with the same payload plus `reason`.
   - Change nothing else in this file.
3. Create `apps/api/src/lib/db-sync/db-mirror-monitor.ts`:
   ```ts
   import { MirrorBlockedError, checkMirrorStatus, getDbFailoverState, getFallbackConnectionString, type MirrorStatus } from '@morphic/db';
   import { consoleSyncLogger, dbSyncTracker, type SyncLogger, type SyncTracker } from './db-sync-log';

   const LAG_ALERT_BYTES = 64 * 1024 * 1024;
   const STALL_MIN_LAG_BYTES = 1024 * 1024;

   // confirmed_flush_lsn from the previous check, to see whether the subscriber is still making progress.
   let lastConfirmedLsn: string | null = null;

   export function resetMirrorHealthStateForTests(): void {
     lastConfirmedLsn = null;
   }

   export interface MirrorHealthDeps {
     check?: () => Promise<MirrorStatus>;
     log?: SyncLogger;
     tracker?: SyncTracker;
   }

   /** Never throws. Every outcome is logged; every unhealthy outcome goes through tracker.fail or tracker.block. */
   export async function runMirrorHealthJob(trigger: 'periodic' | 'boot', deps: MirrorHealthDeps = {}): Promise<void> {
     const check = deps.check ?? (() => checkMirrorStatus());
     const log = deps.log ?? consoleSyncLogger;
     const tracker = deps.tracker ?? dbSyncTracker;
     const alertAfter = trigger === 'boot' ? 1 : 3;
     if (!getFallbackConnectionString()) {
       log.info(`[db-sync] skip kind=replication trigger=${trigger} reason=fallback-not-configured`);
       return;
     }
     if (getDbFailoverState().activeTarget !== 'primary') {
       log.info(`[db-sync] skip kind=replication trigger=${trigger} reason=failover-active`);
       return;
     }
     try {
       const s = await check();
       if (!s.slotExists) {
         lastConfirmedLsn = null;
         tracker.block('kind=replication', { trigger }, new MirrorBlockedError('no-subscriber', 'run pnpm db:mirror-bootstrap'), 'no-subscriber');
         return;
       }
       if (!s.active) {
         tracker.fail('kind=replication', { trigger, lagBytes: s.lagBytes }, new Error('subscriber disconnected (Neon drops the slot after ~40 h)'), { alertAfter });
         return;
       }
       if (s.lagBytes === null || s.confirmedLsn === null) {
         tracker.fail('kind=replication', { trigger }, new Error('slot has no confirmed position'), { alertAfter });
         return;
       }
       // ok() resets the failure count and raises no failure alert. A subscriber whose apply worker keeps failing reconnects and can
       // look "active", so progress is the real health signal: the confirmed position must move when WAL is waiting.
       const stalled = lastConfirmedLsn !== null && s.confirmedLsn === lastConfirmedLsn && s.lagBytes > STALL_MIN_LAG_BYTES;
       lastConfirmedLsn = s.confirmedLsn;
       if (stalled) {
         tracker.fail('kind=replication', { trigger, lagBytes: s.lagBytes }, new Error('replication stalled: confirmed position did not move since the last check'), { alertAfter: 1 });
         return;
       }
       if (s.lagBytes > LAG_ALERT_BYTES) {
         tracker.fail('kind=replication', { trigger, lagBytes: s.lagBytes }, new Error(`replication lag ${s.lagBytes} bytes exceeds ${LAG_ALERT_BYTES}`), { alertAfter: 1 });
         return;
       }
       tracker.ok('kind=replication', { trigger, lagBytes: s.lagBytes });
     } catch (err) {
       tracker.fail('kind=replication', { trigger }, err, { alertAfter });
     }
   }
   ```
4. `db-failover-monitor.ts`:
   a. Inside `runFallbackSyncJob`, insert as the **first statement** of the function body:
      ```ts
      if (deps.run === undefined && syncEngine() === 'replication') return runMirrorHealthJob(trigger);
      ```
      This one change covers both the periodic job (`index.ts:128`) and the boot sync (line ~302).
   b. In `defaultBootSync`, insert as the **first statement**:
      ```ts
      if (syncEngine() === 'replication') return runMirrorHealthJob('boot');
      ```
      The health check is a one-row read, so it must not wait behind the `db-fallback-sync` job lease
      (the lease would otherwise skip the boot check if a sync ran in the last 8 minutes).
   c. In `logStartupConfig`, add `engine: syncEngine()` as the **last** field of the `kv({...})` object.
   d. In `logStartupConfig`, change the `syncOnWrite` field from
      `syncOnWrite: fallbackUrl && syncOnWrite ? 'on' : 'off',` to
      `syncOnWrite: fallbackUrl && syncOnWrite && syncEngine() === 'legacy' ? 'on' : 'off',`
      (the default engine is `legacy`, so existing startup tests keep passing).
   e. In `logStartupConfig`, change `if (process.env.DB_FAILOVER_ENABLED === 'false') {` to
      `if (process.env.DB_FAILOVER_ENABLED === 'false' && syncEngine() === 'legacy') {`
      (with `replication`, failover off is the required setting, not a warning).
   f. In `logStartupConfig`, right after the first `log.info(...)` call, add:
      ```ts
      if (syncEngine() === 'replication' && state.failoverEnabled) {
        log.warn('[db-sync] startup WARNING: DB_SYNC_ENGINE=replication with failover on — any write to the fallback breaks replication. Set DB_FAILOVER_ENABLED=false');
      }
      if (syncEngine() === 'replication' && !periodicOn) {
        log.error('[db-sync] startup ERROR: DB_SYNC_ENGINE=replication but DB_SYNC_INTERVAL_MS is 0 — the mirror health check never runs and a broken mirror would go unnoticed');
      }
      ```
   g. Add the imports `import { syncEngine } from './sync-engine';` and `import { runMirrorHealthJob } from './db-mirror-monitor';`.
5. `db-sync-queue.ts`:
   a. Add `'replication-engine'` to the `reason` union in `SyncEnabledState`.
   b. In `checkSyncOnWriteEnabled`, right after the `fallback-not-configured` line, add:
      ```ts
      if (syncEngine() === 'replication') return { enabled: false, reason: 'replication-engine' };
      ```
      and add `import { syncEngine } from './sync-engine';`.
   c. In `processOne`, the existing `deps.tracker.block('kind=targeted', ids, err)` and `deps.tracker.block('kind=full', ...)` calls:
      pass the reason as a 4th argument: `(err as { reason?: string }).reason ?? 'primary-behind'`.
   d. Change nothing else. The legacy `runTargeted` / `runFull` code stays as it is.

**Acceptance**
- `pnpm --filter @morphic/api typecheck` passes.
- `pnpm --filter @morphic/api test`: same results as the Phase 0 baseline (no new failures).
- `git diff --stat` shows only the five allowed files.

---

## Phase 6 — Integration tests

**Scope**
- READ: `apps/api/**`, `packages/db/**`
- WRITE: create `apps/api/test/lib/db-sync/db-mirror.integration.test.ts` only
- RUN: `pnpm --filter @morphic/api test`
- Precondition (done by the human, Phase 8 step H1): the test Postgres runs with `wal_level=logical`, and the three
  `morphic_*_test` DBs exist and are migrated. If not, the test must **skip**, not fail. Report that it skipped.

**Steps**
1. Copy these parts from `db-switch.integration.test.ts` unchanged: `urlFor`, the `A`, `LOCAL`, `B` constants,
   `available()`, `wipe()`, and the seed helper (`seed`) and anything `seed` needs.
2. Extend the skip check: the test runs only when all three DBs are available **and**
   `select current_setting('wal_level')` on A returns `logical`. Otherwise use
   `{ skip: 'needs morphic_{a,local,b}_test and wal_level=logical' }`.
3. The test role is a superuser, so `LOCAL` is used as both the app URL and the admin URL.
4. Cleanup:
   - `afterEach`: open `const local = openPg(LOCAL)`, `const a = openPg(A)`, `const b = openPg(B)`; run `detachSubscription(local)`,
     then `dropSlotIfExists(a)` and `dropSlotIfExists(b)`. If one of these fails, log it with `console.warn` and continue the cleanup;
     close all three in a `finally`. Never use an empty catch in the test file either.
     Every test also closes every `openPg` it opens in its own `finally`. Never pass `openPg(...)` inline.
   - `beforeEach`: `wipe` A, LOCAL and B (after the subscription is gone, so the TRUNCATE is not replicated).
5. Write these tests, each with the skip option:
   1. **clone copies 22 and empties 4**: seed LOCAL; insert one `sessions` row on B for a user seeded on B;
      `cloneDatabase({ sourceUrl: LOCAL, destinationUrl: B })`; `compareDatabases(LOCAL, B).matches === true`;
      on B, `sessions`, `verifications`, `job_leases` and `request_logs` all have 0 rows.
   2. **same database refused**: `cloneDatabase({ sourceUrl: A, destinationUrl: A })` rejects.
   3. **unknown table refused, destination untouched**: seed B; create `public.zz_extra(id int)` on B;
      `cloneDatabase(LOCAL → B)` rejects with `reason === 'unknown-table'`; B still has its user; drop `zz_extra` in a `finally`.
   4. **dry run**: `cloneDatabase({ sourceUrl: LOCAL, destinationUrl: B, dryRun: true })` returns `committed === false`;
      B's row counts are unchanged.
   5. **bootstrap by replication**: seed A. Then, as the CLI does: `ensurePublication(a)`, `createSlot(a)`,
      `createSubscription(local, A, true)`, `waitForInitialSync(local, 60_000)`;
      `waitUntilMatch(A, LOCAL, { attempts: 20, delayMs: 500 }).matches === true`.
   6. **live changes replicate**: after test 5's setup, on A insert an api key, update the user's name,
      set `users.updated_at = '2026-01-01 00:00:00.123456+00'`, and delete the old api key.
      `waitUntilMatch(A, LOCAL, { attempts: 20, delayMs: 500 }).matches === true`, and on LOCAL
      `select updated_at::text` with `set timezone = 'UTC'` ends with `.123456+00`.
   7. **excluded tables are not replicated**: after test 5's setup, insert a `sessions` row on A;
      wait 3 seconds; LOCAL `sessions` has 0 rows.
   8. **RESTRICT re-point**: before test 5's setup, create providers P1 and P2, a model with **`providerId = P2`**, and a `model_provider_pool` row
      (`modelId` = that model, `providerId` = P1) on A. The model must not belong to P1: `models.provider_id` is `ON DELETE CASCADE`
      and `model_provider_pool.model_id` is `ON DELETE RESTRICT`, so deleting P1 would otherwise fail on A itself with `23503`.
      After the setup, on A update the pool row to P2, then delete P1. `waitUntilMatch` matches.
   9. **switch**: after test 5's setup, `cloneDatabase({ sourceUrl: LOCAL, destinationUrl: B })`, then
      `detachSubscription(local)`, `dropSlotIfExists(a)`, `ensurePublication(b)`, `createSlot(b)`, `createSubscription(local, B, false)`.
      Insert a user on B. `waitUntilMatch(B, LOCAL, { attempts: 20, delayMs: 500 }).matches === true`.
   10. **status**: after test 5's setup, `checkMirrorStatus(A)` returns `slotExists === true`; poll up to 10 s until `active === true`.
   11. **slot in use is protected**: after test 5's setup and once `checkMirrorStatus(A).active === true`,
       `dropSlotIfExists(a, MIRROR_NAME, 1000)` rejects with `reason === 'slot-in-use'` (short wait so the test stays fast).
   12. **healthy idle subscriber makes progress** (proves the assumption behind stall detection): after test 5's setup, read
       `checkMirrorStatus(A).confirmedLsn`; insert 500 `sessions` rows on A (excluded table: it creates WAL that is not replicated);
       poll up to 30 s until `confirmedLsn` changes. If it never changes, **stop and report**: stall detection would raise false alarms.
   13. **stalled subscriber is reported**: after test 5's setup, insert user X directly on LOCAL, then insert the same user X (same id) on A,
       then insert about 2 MB of `sessions` rows on A. The apply worker now fails on every retry. Call `resetMirrorHealthStateForTests()`, then
       `runMirrorHealthJob('periodic', { check: () => checkMirrorStatus(A), tracker: fakeTracker, log: silentLog })` twice, 15 s apart.
       Set `process.env.DATABASE_URL_FALLBACK = LOCAL` for this test (the job skips when no fallback is configured) and restore the old value in a `finally`. The second call must call `fakeTracker.fail`
       with an error message containing `stalled` or `disconnected`. `fakeTracker` records calls to `ok`, `fail` and `block`.

**Acceptance**
- With the preconditions met: all 13 tests pass, and every baseline test still passes.
- Without them: the new file reports skips and nothing fails.

**Stop condition**: if a test fails because the plan's code is wrong (not the test), stop and report
the failing test and error. Do not edit `packages/db/**` in this phase.

---

## Phase 7 — Operator documentation

**Scope**
- READ: `docs/**`, `packages/db/**`
- WRITE: `docs/operations/HOW_TO_MIGRATE_N_SYNC_DB.md` only (add a new section; do not delete old sections)

**Steps**
1. Add `## Section 4 — Mirror replication + switch-to-cold (DB_SYNC_ENGINE=replication)` at the end, **in Indonesian**, matching
   the style of Section 0 (short numbered steps, commands in code blocks).
2. Content = Phase 8 runbook steps H0–H5, M1–M7 and "Migrations from now on", the env var table from Section 10 of this plan,
   and the blocked-reason table from Section 11.
3. At the top of Section 0, add one line: `> If DB_SYNC_ENGINE=replication, use Section 4.`
4. If the `antislop:antislop-copywriting` skill is available, follow it for this text.

**Acceptance**: `git diff --stat` shows only that file.

---

## Phase 8 — Operator runbook (HUMAN ONLY; agents must not run these)

Tick each box when done. Lines marked *verified* were checked by command output, not only reported.

### H0. Gate (before Phase 1)
- [x] **Neon project A (active):** Settings → Postgres → Logical replication → Enable. Do it at a quiet hour:
      **it restarts the compute (connections drop) and cannot be undone.** If the option is missing on the Free plan, stop: this plan cannot be used.
- [x] **Neon project B (cold):** same as above (no traffic, so any time).
- [x] In the SQL Editor of **each** project: `SHOW wal_level;` → `logical`.
      (Reported done by the owner on 2026-11-29 for both projects. Not verified by an agent: the Neon connection available to agents cannot see these projects.)
- [x] Local (HP) Postgres is 13 or newer: **18.6** (reported 2026-11-29). Needed because the subscription connection string keeps
      `channel_binding`, which libpq accepts only from 13.

### H1. Test database (native Postgres in WSL; needed before Phase 0's tests and before Phase 6)
- [x] Cluster started: `sudo pg_ctlcluster 16 main start`; `pg_lsclusters` → `online` (*verified* 2026-11-29).
- [x] Logical WAL on: `sudo -u postgres psql -c "ALTER SYSTEM SET wal_level = logical;"`, then `sudo pg_ctlcluster 16 main restart`;
      `SHOW wal_level` → `logical` (*verified* 2026-11-29).
- [x] Test role `morphic` (password from `.env.test`) exists and is a **superuser** (tests create subscriptions):
      `sudo -u postgres psql -c "ALTER ROLE morphic SUPERUSER;"` (*verified* `rolsuper = t`, 2026-11-29).
- [x] Databases `morphic_test`, `morphic_a_test`, `morphic_local_test`, `morphic_b_test` exist (*verified* 2026-11-29).
      To create one that is missing: `sudo -u postgres psql -c "CREATE DATABASE <name> OWNER morphic"`.
- [x] All four migrated: 24 of 24 journal migrations applied, and a re-run of
      `DATABASE_URL="postgresql://morphic:morphic@localhost:5432/<db>" pnpm db:migrate` changed nothing (*verified* 2026-11-29).
      Note: `drizzle/0005_sweet_api_key_encrypted.sql` and `drizzle/0006_drop_api_key_encrypted.sql` are not in the Drizzle journal, so they never run. This predates this plan.
- **After every WSL restart:** `sudo pg_ctlcluster 16 main start` again before running tests (WSL here runs without systemd).

### H2. Local (HP) one-time setup
- [ ] Back up Local (Section 0.4 of the migration doc) and test the restore. Bootstrap empties Local, including old `request_logs`.
- [ ] Migrate Local as the owner: `DATABASE_URL='<local owner URL>' pnpm db:migrate`. Then, as the Local superuser, give the app role
   access to tables created by that owner, now and in future migrations:
   ```sql
   GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO morphic_app;
   ALTER DEFAULT PRIVILEGES FOR ROLE <owner role used by db:migrate> IN SCHEMA public
     GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO morphic_app;
   ```
   Without this, `pnpm db:mirror-verify` and `pnpm db:switch-to-cold` (which read Local as `morphic_app`) fail with `42501 permission denied`.
- [ ] Add `DATABASE_URL_FALLBACK_ADMIN=<Local superuser URL>` to the HP `.env` only (never Vercel).
- [ ] Migrate both Neon projects: `pnpm db:migrate` (active) and `DATABASE_URL='<other Neon>' pnpm db:migrate`.

### H3. First bootstrap
- [ ] Stop the API.
- [ ] `pnpm db:mirror-bootstrap -- --dry-run`, then `pnpm db:mirror-bootstrap`.
- [ ] `pnpm db:mirror-verify` → `Verdict: MATCH`.

### H4. Enable the replication engine
- [ ] Telegram ops alerts still arrive (the mirror health check reports only through them). Look for a recent alert in the chat, or ask the maintainer how to trigger a test alert.
- [ ] HP `.env`: `DB_SYNC_ENGINE=replication`, `DB_FAILOVER_ENABLED=false`. Keep `DB_SYNC_INTERVAL_MS=600000`.
- [ ] Start the API. The log must show `[db-sync] startup ... engine=replication` and `[db-sync] ok kind=replication trigger=boot`.
- [ ] Make one small test payment. Within a few seconds, the payment row is on Local
   (`pnpm db:mirror-verify` while the site is quiet, or check the row by id).
- Rollback at any time: `DB_SYNC_ENGINE=legacy`, restart. The subscription keeps running harmlessly; drop it with
   `pnpm db:mirror-bootstrap` later or leave it.

### H5. Neon compute size and when to switch
- [ ] In both Neon projects, fix the compute size at **0.25 CU** (no autoscaling). Neon is awake 24/7 (60 s jobs plus the replication
   subscriber), so each project burns 6 CU-hours a day and lasts 100 ÷ 6 ≈ **16.7 days**.
- [ ] Confirm in the console that both projects reset their quota on the **same day** (same organization / billing period).
- **The switch window is narrow.** A 31-day month needs 186 CU-hours against 200 available. The second project must last
   from the switch until the reset, so the active project must already have used **at least 86 CU-hours** when you switch,
   and less than 100 or it shuts down first.
   - Switch when the active project shows **between 88 and 96 CU-hours** used (about day 15–16). Check usage in the console every day from day 13.
   - Switching earlier (for example at 80 CU-hours) makes the second project run out **before** the reset, and both are then suspended.
- [ ] Optional safety net: keep a **third** free Neon project migrated and ready (the Free plan allows up to 100 projects).
   It gives 300 CU-hours a month and turns the narrow window into a wide one. It is used with the same `db:switch-to-cold` steps.

### Monthly switch (active Neon → Local → cold Neon)
- **M1 (day before, site live):** add `DATABASE_URL_COLD=<cold>` to the HP `.env` only. Run `pnpm db:switch-to-cold -- --prepare`.
  Optional, to shorten downtime: build a Vercel deployment with `DATABASE_URL=<cold>` and maintenance off, but do not assign it to the domain yet;
  in M5 promote it instead of redeploying. Try this once before relying on it.
- **M2:** Vercel `MAINTENANCE_MODE=true`, redeploy, confirm 503. Do not issue refunds until M7.
- **M3:** stop the API.
- **M4:** `pnpm db:switch-to-cold -- --dry-run`, then `pnpm db:switch-to-cold`.
  The dry run really COPYs all 22 tables into cold and then rolls back, so cold receives the data twice in WAL/history.
  Fine while the database is small; skip the dry run here once the database nears half of the Neon project storage limit.
- **M5:** swap URLs: HP `DATABASE_URL=<cold>`, `DATABASE_URL_COLD=<old active>`; Vercel `DATABASE_URL=<cold>` (redeploy or promote).
- **M6:** start the API; check for `ok kind=replication`; `pnpm db:mirror-verify` → `MATCH`.
- **M7:** turn maintenance off; check login, balance, one API request and one small checkout. Check PayPal/Duitku for webhooks and refunds sent during maintenance.

**Rollback before M6:** put the old URLs back on the HP and Vercel, run `pnpm db:mirror-bootstrap` (the mirror now points at cold),
start the API, turn maintenance off. The cold database holds only a copy, so it can be left as it is.

### Migrations from now on
- Schema changes are **not** replicated. The order depends on the change, because Local must always accept every column Neon sends:
  - **Adding** a table or column: migrate **Local first**, then the active Neon, then the cold Neon.
  - **Dropping** a column or table: migrate the **active Neon first**, then Local, then the cold Neon.
    (If Local drops a column first, Neon keeps sending it and replication stops.)
  - After migrating Local as the owner, the default privileges from H2 ("Migrate Local as the owner") give `morphic_app` access to new tables. If a migration ran as a
    different role, repeat the `GRANT` from that H2 step.
- A new table must have a primary key and must be added to `SYNC_PLAN` (otherwise `unknown-table` blocks every mirror command).
  To mirror it **without** re-copying everything (which costs Neon egress against the 5 GB monthly limit):
  1. Migrate Local, then the active Neon.
  2. On the active Neon: `ALTER PUBLICATION morphic_mirror ADD TABLE public.<new_table>;`
  3. On Local, as superuser: `ALTER SUBSCRIPTION morphic_mirror REFRESH PUBLICATION;` (copies only the new table).
  4. `pnpm db:mirror-verify` while the site is quiet.
  The cold Neon's publication is updated automatically by the next `pnpm db:switch-to-cold -- --prepare`.

### If `pnpm db:migrate` fails
`cli-migrate.ts` passes the URL to postgres-js unchanged, including `channel_binding=require` (it is in your `.env` files).
If a migration fails with an error that mentions `channel_binding` or an unknown/unrecognized parameter, run that one command with
`&channel_binding=require` removed from the URL and `sslmode=verify-full` instead of `sslmode=require` (Neon's recommendation when channel binding is not used).
Do not edit `cli-migrate.ts` for this; it is outside this plan.

---

## 10. Environment variables

| Variable | Where | Default | Meaning |
|---|---|---|---|
| `DB_SYNC_ENGINE` | HP | `legacy` | `replication` turns off the legacy sync jobs and turns on the mirror health check |
| `DB_FAILOVER_ENABLED` | HP | on when a fallback is set | Must be `false` with `replication` (a write to Local breaks replication) |
| `DATABASE_URL_FALLBACK_ADMIN` | HP `.env` only | unset | Local superuser URL, used only by the mirror CLIs |
| `DATABASE_URL_COLD` | HP `.env` only | unset | Target of `db:switch-to-cold`. Never on Vercel. |
| `DB_SYNC_INTERVAL_MS` | HP | `600000` | Unchanged; drives the mirror health check |

## 11. Blocked reasons and failures (`[db-sync] BLOCKED reason=...` / `FAIL kind=replication`)

| Reason | Meaning | Fix |
|---|---|---|
| `no-subscriber` | The active Neon has no `morphic_mirror` slot | `pnpm db:mirror-bootstrap` |
| `FAIL kind=replication` "subscriber disconnected" | Local is not connected (HP offline, Postgres down, apply error) | Check Local Postgres logs. If offline more than ~40 h, bootstrap |
| `FAIL kind=replication` "replication stalled" | WAL is waiting but the confirmed position did not move between two checks: the apply worker on Local keeps failing | Check Local Postgres logs for the apply error (often a duplicate key or a schema mismatch); fix it, or bootstrap |
| `FAIL kind=replication` "slot has no confirmed position" | The slot exists but never received a confirmation | Check that Local's subscription is enabled; bootstrap if it stays like this |
| `FAIL kind=replication` "replication lag … exceeds" | Local stopped applying changes (often a schema mismatch). Neon keeps the WAL, which grows toward the storage limit | Check Local Postgres logs for the apply error; fix the schema order (see "Migrations from now on"); if it cannot be fixed, bootstrap |
| `wal-level-not-logical` | Logical replication not enabled on that Neon | Enable it in the Neon console (H0) |
| `slot-in-use` | Tried to drop a slot a subscriber still uses | Run the detach step first; never drop it by hand |
| `initial-sync-timeout` | Bootstrap copy did not finish in 10 min | Check Local Postgres logs, then bootstrap again |
| `unknown-table` / `missing-table` | Schema differs from `SYNC_PLAN` | Migrate; add new tables to `SYNC_PLAN` |
| `migration-mismatch` | Source and destination migrations differ | `pnpm db:migrate` on the behind side |
| `clone-verify-failed` | Hash mismatch after COPY; rolled back | Report; do not switch |
| `postgres-too-old` | Local is older than Postgres 13 | Upgrade Local Postgres |

## 12. Out of scope (do not do in any phase)

- Removing the legacy sync code (`syncPrimaryToFallback`, `syncTargetedToFallback`, `checkDeepParity`). That happens after a month of stable `replication`.
- Any change under `apps/web/**`.
- Reducing the 60 s background jobs to save Neon compute. Worth doing, but it is a separate task.
- Mirroring `request_logs`, `sessions`, `verifications` or `job_leases`. Excluded by decision of the owner.
- Using the fallback-failover feature (`DB_FAILOVER_ENABLED=true`) together with `DB_SYNC_ENGINE=replication`.
