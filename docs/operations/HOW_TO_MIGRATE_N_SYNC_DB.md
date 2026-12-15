# Database Migration and Failover Guide: Neon Primary ↔ Local PostgreSQL

The guide has these parts:

1. **[Section 1 — Primary (Neon) → Fallback (local PostgreSQL)](#section-1--primary-neon--fallback-local-postgresql)**: the everyday backup, and what to do when Neon hits its quota.
2. **[Section 2 — Fallback (local PostgreSQL) → Primary (Neon)](#section-2--fallback-local-postgresql--primary-neon)**: moving transaction data back to Neon after the quota resets.

> [!IMPORTANT]
> **Current setup: web on Vercel, API and local Postgres on a phone.** Use [Section 0](#section-0--move-neon-a--local--neon-b-web-on-vercel).
> On Vercel `127.0.0.1` is not the phone, so the web cannot use the local Postgres. `DB_FAILOVER_ENABLED=false` and `DB_FORCE_FALLBACK=false` are required. The `DB_FORCE_FALLBACK=true` steps in Sections 1.5 and 2 are only for a web and API on the same machine. `DATABASE_URL_FALLBACK` is not needed on Vercel.

---

## Section 0 — Move Neon A → local → Neon B (web on Vercel)

> If `DB_SYNC_ENGINE=replication`, use Section 4.

### 0.1 Safeguards

- At the Neon HTTP layer, a read query is tried up to 3 times. A write is retried only when the connection failed before the request was sent.
- **With failover on, writes can run twice.** When an error triggers failover, the query or the whole transaction callback is run again on the local database, writes included (`packages/db/src/index.ts`). A write that had already reached Neon then exists on both sides. Reconcile before relying on the result.
- A Telegram alert is sent at most once every 10 minutes.
- Sync Neon → local is refused (`[db-sync] BLOCKED reason=primary-behind`) when Neon is empty, or the local ledger or usage has more or newer rows. Local data is not changed.
- `db:sync-to-primary` is refused when the destination has rows the local database lacks. The operator types the destination host.
- Every prune, sync-to-primary and deep parity run writes a report to `DB_AUDIT_DIR` (default `~/.morphic-audit`).

Limit of these safeguards: a change that adds no ledger or usage row (for example a user profile) is not detected as "local is newer".

### 0.2 Preparation, while Neon A is still healthy

1. Change the `morphic_app` password. Keep the pg credentials in `~/.pgpass` (mode 0600).
2. New, empty B: `DATABASE_URL='<B>' pnpm db:migrate`. **Do not run `db:seed`.** The local migrations must also match.
3. `pnpm db:sync-fallback --prune-deleted --dry-run`, check the IDs, then run it without `--dry-run`.
4. Resolve rows that exist only locally, one ID at a time. An `expired` payment: check Duitku first. Not paid: delete it locally. Paid: copy the row to A and process it through the webhook.
5. Make a backup (0.4) and pass the restore test.
6. Rehearse once with a throwaway B.

### 0.3 Moving day

From step 1 until testing is finished, make no refunds in PayPal or Duitku, and stop every development machine that uses Neon A.

1. Vercel: `MAINTENANCE_MODE=true`, redeploy, confirm the site answers 503. Old deployment URLs keep the old environment, so turn on Deployment Protection.
2. Wait for streams to finish, then stop the API.
3. `pnpm db:sync-fallback --prune-deleted`, then `pnpm db:parity --deep`. It must say `MATCH`. If A cannot be reached, skip this step and record it as unverified.
4. Back up the local database and pass the restore test (0.4).
5. On the phone, set `DATABASE_URL` to B. **The API stays off.**
6. `pnpm db:sync-to-primary --dry-run`, then `pnpm db:sync-to-primary --force-full`.
7. `pnpm db:parity --deep`. Anything other than `MATCH`: stop, and do not lift maintenance.
8. Vercel: set `DATABASE_URL` to B, redeploy, maintenance still on.
9. Start the API. The log shows host B, `activeTarget=primary`, and no `BLOCKED`.
10. Copy `~/.morphic-audit` off the phone. Remove `MAINTENANCE_MODE`, redeploy. Test login, balance, one API request and one small checkout.
11. Check PayPal refunds and disputes raised during maintenance and resend webhooks that did not arrive. Match Duitku orders and refunds.

Rollback before step 9: set `DATABASE_URL` back to A on the phone and on Vercel, start the API, then lift maintenance. Once the API has written to B, going back to A is only possible through B → local → A, with A emptied first.

`BETTER_AUTH_SECRET` and the encryption keys must not change.

### 0.4 Encrypted backup and restore test

```bash
set -o pipefail; umask 077
F=morphic-$(date +%Y%m%d-%H%M).dump.gpg
pg_dump -Fc -h 127.0.0.1 -U morphic_app -d morphic \
  | gpg --pinentry-mode loopback --no-symkey-cache --symmetric --cipher-algo AES256 -o "$F"
echo "result: $?"   # must be 0

# Restore test. Create the test database as a superuser, owned by morphic_app.
gpg --pinentry-mode loopback --no-symkey-cache -d "$F" \
  | pg_restore --no-owner --no-privileges -h 127.0.0.1 -U morphic_app -d morphic_restore_test
echo "result: $?"   # must be 0
DATABASE_URL='postgresql://morphic_app:<password>@127.0.0.1:5432/morphic_restore_test?sslmode=disable' \
  pnpm db:parity --deep   # must say MATCH
```

Keep the passphrase and one copy of the backup off the phone. Delete the test database afterwards, and the backup after 14 days.

### 0.5 When `--deep` does not match

- **Rows only in local:** see 0.2 step 4.
- **`usage_records` or `payment_events` differ in content:** append tables are not overwritten. When a model or provider is deleted on A, the related column on A becomes null while local still has the value. Delete the same model or provider locally (check its foreign keys), then repeat.
- **Ledger differs:** do not continue. Find the listed user before moving anything.

---

## Section 1 — Primary (Neon) → Fallback (local PostgreSQL)

### 1.1 How it works

While the system runs normally with Neon as primary (`activeTarget=primary`), the application keeps the local PostgreSQL in sync through 4 mechanisms (`packages/db/src/index.ts`, `packages/db/src/sync.ts`, `apps/api/src/lib/db-sync/db-failover-monitor.ts`, `apps/api/src/lib/db-sync/db-sync-queue.ts`):

1. **Startup self-check and sync on boot (`DB_SYNC_ON_BOOT`)**
   - 3 seconds after the API starts, `scheduleStartupSelfCheck()` checks connectivity, role permissions, Drizzle migration count and hash, and parity between Neon and local.
   - If the local Postgres is not ready (unreachable, missing permissions or mismatched migrations), the server sends a Telegram alert and does **not** sync.
   - If it is healthy, Neon is online and the two differ, `runFallbackSyncJob('boot')` runs `syncPrimaryToFallback({ skipLogs: true })` under a `runLeased` lease so nodes do not collide.

2. **Sync on write for critical transactions (`DB_SYNC_ON_WRITE`)**
   - Right after a **payment** (`apps/api/src/lib/notify.ts`, `apps/api/src/routes/webhooks.ts`) or **redeem** (`apps/api/src/handlers/redeem.ts`) transaction commits on Neon, the API calls `scheduleTargetedSync()` without waiting (the user response is not blocked).
   - The queue debounces (`1500 ms`), tries `syncTargetedToFallback` (only the related user, payment and redeem rows), retries once after `2000 ms`, then escalates to `syncPrimaryToFallback({ skipLogs: true })`. If that still fails, a `GIVE-UP` alert goes to Telegram.

3. **Periodic sync (`DB_SYNC_INTERVAL_MS`)**
   - Every 10 minutes (default `600000 ms`), a job in `apps/api/src/index.ts` runs `syncPrimaryToFallback({ skipLogs: true })` to keep all tables up to date.
   - All sync jobs (targeted, boot, periodic, escalation) share the `runExclusiveSync` mutex, so they never overlap.

4. **Sticky auto-failover (`DB_FAILOVER_ENABLED`)**
   - The `db` proxy and `withTransaction()` in `packages/db/src/index.ts` detect Neon quota and connection errors with `isNeonFailoverError()` (for example quota exhausted, HTTP `402`/`429`/`502`/`503`/`504`, `ECONNREFUSED`, `ETIMEDOUT`, PG codes `53300`/`08*`/`57P*`). Application SQL errors (for example constraint `23*`, `InsufficientCreditsError`) do **not** trigger failover.
   - Once failover is active:
     - The target becomes `fallback` and stays there (**sticky**) in process memory until the server restarts or the mode is forced by environment.
     - Every running `primary → fallback` job is cancelled (`SyncAbortedError`), so new local data is never overwritten by older Neon data.
     - The API sends a `🚨 [DB FAILOVER]` Telegram alert with the last parity summary.
     - The failed query or transaction callback is run again on the local database (see 0.1).

**How each kind of table is copied (`SYNC_PLAN` in `packages/db/src/sync-plan.ts`):**
- **`upsert` tables** (`users`, `balances`, `payments`, `entitlements`, `reservations`, `packages`, `models`, `providers`, and so on): copied by primary key with `ON CONFLICT (pk) DO UPDATE`.
- **`append_watermark` tables** (`admin_audit_log`, `usage_records`, `payment_events`, `credit_ledger`, `request_logs`): read `max(created_at)` at the destination, step back 60 minutes (overlap window), then `INSERT ... ON CONFLICT DO NOTHING`.
- **Rows are not deleted by default.** A `primary → fallback` sync deletes only with `--prune-deleted` or `DB_SYNC_PRUNE=true`, and only in `api_keys`, `sessions`, `verifications`, `accounts` and `two_factor`. Payments, ledger and usage are never deleted.

---

### 1.2 `.env` / `.env.production` variables for Primary → Fallback

| Variable | Example / value | Purpose |
|---|---|---|
| `DATABASE_URL` | `postgresql://neondb_owner:...@ep-...neon.tech/neondb?sslmode=require` | Neon primary connection |
| `DATABASE_URL_FALLBACK` | `postgresql://morphic_app:...@127.0.0.1:5432/morphic?sslmode=disable` | Local PostgreSQL connection (when empty, sync and failover are fully off) |
| `DB_FAILOVER_ENABLED` | `true` *(on by default when a fallback is set)* | Allow auto-failover on Neon quota or network errors (`false` turns it off) |
| `DB_FORCE_FALLBACK` | `false` *(set `true` when Neon is at its limit)* | Force the API to use local Postgres from boot |
| `DB_SYNC_ON_BOOT` | `true` *(default on)* | Parity self-check and initial sync 3 seconds after boot (`false` turns the boot sync off) |
| `DB_SYNC_ON_WRITE` | `true` *(default on)* | Mirror payments and redeems right after commit (`false` turns it off) |
| `DB_SYNC_ON_WRITE_DEBOUNCE_MS` | `1500` *(default)* | Debounce of the targeted sync queue, in milliseconds |
| `DB_SYNC_PRUNE` | `false` *(default off)* | `true`: the periodic sync also deletes local access rows already deleted on Neon |
| `DB_SYNC_INTERVAL_MS` | `600000` *(default, 10 minutes)* | Periodic sync interval (`0` turns it off) |

> [!IMPORTANT]
> **What must change in `.env` / `.env.production` when Neon enters its limit:**
> ```env
> DB_FORCE_FALLBACK=true
> ```
> **Why:** without it, if the API restarts mid-month, or right when Neon has just reset, it boots in `primary` mode and runs the boot sync (`Neon → Local`), which can overwrite new local data or use up the Neon quota again.

---

### 1.3 Local PostgreSQL migration and permissions (first setup)

Before the fallback can be used, the local PostgreSQL needs the same Drizzle schema as Neon, and the application role needs read and write rights:

1. **Run the Drizzle migrations on the local database.**
   `packages/db/drizzle.config.ts` reads `process.env.DATABASE_URL` (`dotenv` does not override shell variables). To migrate the local database without editing `.env`, set `DATABASE_URL` for one command:
   ```bash
   DATABASE_URL="postgresql://postgres:PASSWORD@127.0.0.1:5432/morphic?sslmode=disable" pnpm db:migrate
   ```
2. **Give the `DATABASE_URL_FALLBACK` role `USAGE` on schema `public` and `SELECT, INSERT, UPDATE, DELETE` on all tables**, then run `pnpm db:parity --no-fail` until it shows:
   ```text
   Fallback Host: 127.0.0.1:5432 (ONLINE, perms=OK)
   Migrations:    MATCH (primary=..., fallback=...)
   ```

---

### 1.4 CLI commands (Primary → Fallback and parity)

#### A. `pnpm db:parity` (`packages/db/src/cli-parity.ts`)
Checks both databases are reachable, local permissions, Drizzle migrations, the 26 schema tables, maximum lag, and financial and auth parity (`balances`, `payments`, `credit_ledger`, `api_keys`).

| Command | Description |
|---|---|
| `pnpm db:parity` | Full table and financial report; **exit 1** when `isCriticalMatch` is `false` (DRIFT) |
| `pnpm db:parity --no-fail` | Same, but **exit 0** even on DRIFT (for manual monitoring, or while Neon is offline) |
| `pnpm db:parity --deep` | Compare **row contents** and balances against the ledger. Run while the web is in maintenance and the API is stopped; **exit 1** on a difference |
| `pnpm db:parity --verify-audit` | Check the audit report chain |
| `pnpm db:parity --json` | Print the report as JSON |

#### B. `pnpm db:sync-fallback` (`packages/db/src/cli-sync.ts`)
Copies data manually, one way, **Neon primary → local fallback**, then prints a parity report.

| Flag | Description |
|---|---|
| *(none)* | Incremental sync (append tables use the `max(created_at) - 60m` watermark), including `request_logs` |
| `--dry-run` | Only count the rows that would be read; **write nothing** locally |
| `--skip-logs` | Skip `request_logs` (faster, it is the largest table) |
| `--force-full` | Ignore the watermark on append tables; scan every row to fill old gaps |
| `--prune-deleted` | Delete local `api_keys`, `sessions`, `verifications`, `accounts`, `two_factor` rows that no longer exist on Neon |
| `--allow-empty-prune` | Allow pruning when the Neon table is empty |
| `--allow-behind` | Copy even though Neon looks older (**overwrites local data**) |
| `--json` | Print the sync summary and the following parity report as JSON |

---

### 1.5 Steps when Neon starts hitting its limit

1. Check whether the failover alert arrived in Telegram (`🚨 [DB FAILOVER] ...`), or run `pnpm db:parity --no-fail`.
2. Add or change in `.env` / `.env.production`:
   ```env
   DB_FORCE_FALLBACK=true
   ```
3. Restart the API so `activeTarget=fallback` holds from boot. The startup log must show:
   ```text
   [db-sync] startup ... activeTarget=fallback ...
   [db-sync] startup WARNING: DB_FORCE_FALLBACK=true — serving from the fallback DB; primary->fallback syncing is DISABLED
   ```
4. While `DB_FORCE_FALLBACK=true`, do **not** change data directly in the Neon dashboard. All user transactions run normally on the local PostgreSQL.

---

## Section 2 — Fallback (local PostgreSQL) → Primary (Neon)

Use this when the Neon limit has ended.

### 2.1 How it works

After the Neon quota resets, the transaction data collected locally during the limit is moved back to Neon with the semi-automatic CLI `pnpm db:sync-to-primary` (`packages/db/src/cli-sync-to-primary.ts` → `syncFallbackToPrimary()` in `packages/db/src/sync.ts`).

**Why it is not automatic:**
- It avoids split-brain if Neon recovers briefly and fails again halfway.
- It gives the operator the chance to pause writes, read the parity difference, and confirm writing to the production Neon database.

**What `pnpm db:sync-to-primary` does:**
1. **Static guards (before any database connection):**
   - Rejects unknown flags (`parseArgs` with `strict: true`; a mistyped flag exits 1).
   - Requires `DATABASE_URL_FALLBACK` to exist and to differ from `DATABASE_URL`.
   - For a live write without `--yes`, requires an interactive terminal; in a non-interactive or `--json` run it exits 1.
2. **Pre-flight checks and pre-sync parity (`checkDatabaseParity`):**
   - Checks that Neon and local are reachable, local permissions are OK and migrations match.
   - If all row counts and per-user balances already `EXACT MATCH` (and there is no `--force-full`), it stops without writing.
   - If Neon has rows the local database lacks, a live run is refused unless `--allow-extra` is given.
   - If an `upsert` table has **more** rows locally than on Neon (for example `packages` or `sessions`), it prints a **`Reverse upsert notice`** before the confirmation prompt.
   - For a live write, the operator must type the destination host.
3. **Copy (local → Neon, in foreign key order, Tier 1 → Tier 5):**
   - `upsert` tables: read locally, written to Neon with `ON CONFLICT (pk) DO UPDATE` (newer local data overwrites the older Neon data).
   - `append_watermark` tables: rows since Neon's `max(created_at) - 60 minutes` (or all rows with `--force-full`), written with `ON CONFLICT DO NOTHING`.
   - It **never runs `DELETE`** on Neon.
4. **Post-sync parity:**
   - Runs `checkDatabaseParity()` again and suggests `--force-full` when append tables still have gaps older than the latest Neon timestamp.

> [!WARNING]
> **Deleted rows and non-primary-key unique constraints (`packages` and others)**
> Because sync never deletes rows:
> - If a row was **deleted on Neon** earlier but still exists locally (for example 20 local `packages` rows against 9 on Neon), `sync-to-primary` **upserts all 20 into Neon**: the 11 old packages come back, **or the run fails with `[23505] duplicate key value violates unique constraint "packages_name_unique"`** when two rows have different `id` and the same `name`.
> - If that happens, clean up the stale local rows (or resolve the duplicates) and run `pnpm db:sync-to-primary` again.

---

### 2.2 `.env` / `.env.production` variables for the switch back

**The timing of the `.env` change matters.**

- **BEFORE and DURING `pnpm db:sync-to-primary`, keep:**
  ```env
  DB_FORCE_FALLBACK=true
  ```
  Do not set it to `false` yet. `pnpm db:sync-to-primary` reads `DATABASE_URL` (Neon) and `DATABASE_URL_FALLBACK` (local) directly even with `DB_FORCE_FALLBACK=true`. Leaving it `true` means that if the API starts by accident, it will not overwrite local data from Neon.

- **AFTER `pnpm db:sync-to-primary` and `pnpm db:parity` finish and match, set:**
  ```env
  DB_FORCE_FALLBACK=false
  ```
  *(or remove the line). Make sure `DB_FAILOVER_ENABLED=true`, `DB_SYNC_ON_WRITE=true`, `DB_SYNC_ON_BOOT=true` and `DB_SYNC_INTERVAL_MS=600000` are in effect, then restart the API.*

---

### 2.3 CLI commands (Fallback → Primary)

#### `pnpm db:sync-to-primary` (`packages/db/src/cli-sync-to-primary.ts`)

| Flag | Default | Purpose |
|---|---|---|
| `--dry-run` | `false` | Pre-sync parity and a count of the rows that would be copied, **without writing to Neon** |
| `--skip-logs` | `false` | Skip `request_logs` so auth and financial tables finish quickly |
| `--force-full` | `false` | Ignore the `max(created_at)` watermark on append tables (fills old gaps) and run even when row counts `EXACT MATCH` |
| `--allow-extra` | `false` | Write even though the destination has rows the local database lacks |
| `--yes` | `false` | Skip the prompt that asks you to type the destination host |
| `--json` | `false` | JSON output (`preParity` and `syncReport`); a live write **also needs** `--yes` |
| `-- --help` | `false` | Print the CLI help (use `--` so `pnpm` does not take it) |

---

### 2.4 Full procedure when the Neon limit ends

```mermaid
flowchart TD
    A["1. DB_FORCE_FALLBACK=true still set"] --> B["2. Neon ONLINE and migrations MATCH:<br/>pnpm db:parity --no-fail"]
    B --> C["3. Stop the API<br/>(no new writes to local Postgres)"]
    C --> D["4. Dry run:<br/>pnpm db:sync-to-primary --dry-run"]
    D --> E["5. Live sync:<br/>pnpm db:sync-to-primary"]
    E --> F{"6. Append tables still DRIFT?"}
    F -- "Yes (old gap)" --> G["Run:<br/>pnpm db:sync-to-primary --force-full"]
    G --> H["7. Final check:<br/>pnpm db:parity"]
    F -- "No" --> H
    H --> I["8. Set DB_FORCE_FALLBACK=false<br/>and start the API"]
```

1. **Check the starting state and that Neon is online.**
   With `DB_FORCE_FALLBACK=true` still in `.env`, run:
   ```bash
   pnpm db:parity --no-fail
   ```
   `Primary Host` must be `ONLINE`, `Fallback Host` `ONLINE, perms=OK`, and `Migrations: MATCH`. If migrations differ, align them with `pnpm db:migrate` first.

2. **Stop the API (short maintenance).**
   Stop the API process (for example `pm2 stop morphic-api`, or the running Node process) so no new transaction reaches local Postgres while data is copied to Neon.

3. **Dry run first:**
   ```bash
   pnpm db:sync-to-primary --dry-run
   ```
   Look at:
   - The total rows that would be copied.
   - Any `upsert` table with more rows locally (such as `packages` or `sessions`). If old local rows should not come back on Neon, remove them locally before step 4.

4. **Run the live local → Neon sync:**
   ```bash
   pnpm db:sync-to-primary
   ```
   *(If `request_logs` is very large and transaction and balance data should go first, run `pnpm db:sync-to-primary --skip-logs`, then the full `pnpm db:sync-to-primary`.)*
   At the confirmation prompt, check source and destination, then type the destination host.

5. **Use `--force-full` if append tables still have a historical gap.**
   If post-sync parity still differs for `credit_ledger`, `payment_events`, `usage_records`, `request_logs` or `admin_audit_log` (a gap older than Neon's `max(created_at)`), run:
   ```bash
   pnpm db:sync-to-primary --force-full
   ```

6. **Validate final parity:**
   ```bash
   pnpm db:parity
   ```
   `Financial & Auth Integrity` must show `delta=0` for Total Credits Balance, Paid Payments, Credit Ledger Entries and Active API Keys, and the verdict must be `EXACT MATCH` or `CRITICAL MATCH`.

7. **Turn Neon primary back on and start the API.**
   In `.env` / `.env.production`:
   ```env
   DB_FORCE_FALLBACK=false
   ```
   Restart the API. The startup log must be back to normal:
   ```text
   [db-sync] startup primary=ep-...neon.tech fallback=127.0.0.1:5432 activeTarget=primary failover=on syncOnWrite=on debounceMs=1500 periodicIntervalMs=600000 syncOnBoot=on
   [db-sync] startup check primary=ONLINE fallback=ONLINE permissions=ok migrations=match parity=...
   ```

---

## Section 3 — Troubleshooting and things not to do

| Situation / error | Cause and fix |
|---|---|
| Do not restart the API with `DB_FORCE_FALLBACK=false` before `db:sync-to-primary` has finished | The startup self-check and the periodic sync run `syncPrimaryToFallback`, so stale Neon data would overwrite new local data. |
| `[23505] duplicate key value violates unique constraint "..."` during `sync-to-primary` | Two rows with different `id` (primary key) locally and on Neon share a `UNIQUE` value (for example `packages.name`, `users.email`, `redeem_codes.code`). Resolve the duplicate locally and run `pnpm db:sync-to-primary` again (safe to repeat, it is idempotent). |
| `Live sync in non-interactive/--json mode requires --yes` | A live write without an interactive terminal, or `--json` without `--yes`. Use `--dry-run` to simulate, or add `--yes` if you are sure you want to write to Neon. |
| `Row counts & balances already match (EXACT MATCH)` although column contents changed | `checkDatabaseParity` compares row counts and `balances`, not other column contents (for example a revoked `api_keys` row or an updated `users` profile), and ignores `sessions` and `job_leases` for the exact match. Use `pnpm db:sync-to-primary --force-full` to upsert every row. |
| `Unknown option '...'` | `cli-sync-to-primary.ts` uses `parseArgs` with `strict: true`, so a typo (such as `--dryrun`) never runs the live mode. Check the spelling with `pnpm db:sync-to-primary -- --help`. |

---

## Section 4 — Mirror replication and switch-to-cold (DB_SYNC_ENGINE=replication)

- **Mirror (active Neon → local):** built-in Postgres logical replication. Changes reach local within seconds. The API copies nothing; it only checks the mirror's health.
- **Monthly switch (local → cold Neon):** `pnpm db:switch-to-cold` copies local to the cold Neon, verifies the contents, then points the mirror at that Neon.
- Of 26 tables, 22 are mirrored and copied. `request_logs`, `sessions`, `verifications` and `job_leases` are not. These four are emptied in the destination database on a switch, and in local on bootstrap.
- After a switch every web user has to log in again (API keys keep working). `request_logs` history starts from zero in the new database. Old logs exist only on the previous Neon (until it is used again) and in backups.

### 4.1 H0 — Enable logical replication

1. **Neon A (active):** Settings → Postgres → Logical replication → Enable. Do it at a quiet hour. **The compute restarts (connections drop) and this setting cannot be undone.** If the option is missing on the Free plan, stop: the method in Section 4 cannot be used.
2. **Neon B (cold):** do the same (no traffic, so any time works).
3. In the SQL Editor of **each** project, this must return `logical`:
   ```sql
   SHOW wal_level;
   ```
4. The local Postgres (phone) must be version 13 or newer. The subscription connection string keeps `channel_binding`, which libpq accepts only from version 13.

### 4.2 H1 — Test databases (native Postgres on WSL)

Needed before running `pnpm --filter @morphic/api test`.

1. Start the cluster. `pg_lsclusters` must show `online`:
   ```bash
   sudo pg_ctlcluster 16 main start
   pg_lsclusters
   ```
2. Enable logical WAL, then confirm the result is `logical`:
   ```bash
   sudo -u postgres psql -c "ALTER SYSTEM SET wal_level = logical;"
   sudo pg_ctlcluster 16 main restart
   sudo -u postgres psql -c "SHOW wal_level;"
   ```
3. The test role `morphic` (password as in `.env.test`) must exist and be **superuser**, because tests create subscriptions:
   ```bash
   sudo -u postgres psql -c "ALTER ROLE morphic SUPERUSER;"
   ```
4. These databases must exist:
   - `morphic_test`
   - `morphic_a_test`, `morphic_local_test`, `morphic_b_test`
   - `morphic_mirror_a_test`, `morphic_mirror_local_test`, `morphic_mirror_b_test` (used by the mirror tests; without them those tests are skipped)

   Create any that are missing:
   ```bash
   sudo -u postgres psql -c "CREATE DATABASE <name> OWNER morphic"
   ```
5. Migrate every database above:
   ```bash
   DATABASE_URL="postgresql://morphic:<password>@localhost:5432/<name>" pnpm db:migrate
   ```
   `drizzle/0005_sweet_api_key_encrypted.sql` and `drizzle/0006_drop_api_key_encrypted.sql` are not in the Drizzle journal, so they are never run.
6. **After every WSL restart**, run `sudo pg_ctlcluster 16 main start` again before the tests (WSL here runs without systemd).

### 4.3 H2 — Local (phone) setup, once

1. Back up the local database and pass the restore test (0.4). **Bootstrap empties local, including old `request_logs`.**

   **`pg_dump` and `pg_restore` must not be older than the server.** If the Postgres server is newer than the client (for example server 18.7 on Termux and `pg_dump` 15.18 on Debian), `pg_dump` stops with `aborting because of server version mismatch`. Run the backup and restore test with a client of the same version or newer (on Termux, usually from the Termux shell itself), or install a matching client. Check with `pg_dump --version` and `psql -h 127.0.0.1 -d postgres -Atc "select version()"`.

   Debian 12 ships only client 15. Client 18 is available from the official PostgreSQL repository (PGDG). With it, every command can run from the Debian shell, including when the Postgres server runs on Termux:
   ```bash
   install -d /usr/share/postgresql-common/pgdg
   curl -fsS -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc
   echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list
   apt-get update && apt-get install -y postgresql-client-18
   ```
   This worked on Debian 12 arm64 (proot on Termux), with client 18.7.

   Notes on the restore test:
   - `morphic_app` has no `CREATEDB` right. Create the test database as a superuser (`createdb -h 127.0.0.1 -U <superuser> -O morphic_app morphic_restore_test`), then restore as `morphic_app`.
   - Run `pnpm db:parity --deep` from the repository folder, not from the backup folder. It compares `DATABASE_URL` (set to the test database URL) with `DATABASE_URL_FALLBACK` from `.env`. The `request_logs` and `sessions` tables are not compared.
   - gpg fails with `Invalid passphrase` when the passphrase is empty. Run it again and enter one.
2. Migrate the local database as its owner:
   ```bash
   DATABASE_URL='<local owner URL>' pnpm db:migrate
   ```
3. As the local superuser, give the application role access to the owner's tables, both existing ones and those from later migrations:
   ```sql
   GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO morphic_app;
   ALTER DEFAULT PRIVILEGES FOR ROLE <owner role used by db:migrate> IN SCHEMA public
     GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO morphic_app;
   ```
   Without it, `pnpm db:mirror-verify` and `pnpm db:switch-to-cold` (which read local as `morphic_app`) fail with `42501 permission denied`.

   **Skip step 3 if `morphic_app` itself owns the tables**, that is, if migrations are always run as `morphic_app`. Check with `SELECT tableowner, count(*) FROM pg_tables WHERE schemaname = 'public' GROUP BY 1;`. Later migrations must then also run as `morphic_app`. If another role runs them, this `GRANT` is needed.
4. Add `DATABASE_URL_FALLBACK_ADMIN=<local superuser URL>` **only** to the phone's `.env`. Never on Vercel.

   This URL must point to the same local database as `DATABASE_URL_FALLBACK` (same host, port and database name), but with a superuser role. Only the mirror CLI uses it, to create and drop the subscription. The API must not use it.

   **When local Postgres runs on Termux (Android):**
   - The superuser is not `postgres` but the Termux user (shaped like `u0_aXXX`). Check with `psql -h 127.0.0.1 -d postgres -c "select current_user"`.
   - URL shape, assuming the local superuser logs in without a password (trust, loopback only). Match it to your settings:
     ```env
     DATABASE_URL_FALLBACK_ADMIN=postgresql://u0_aXXX@127.0.0.1:5432/morphic?sslmode=disable
     ```
   - `wal_level=replica` is enough on local, because `logical` is required only on the Neon side.
   - Android may stop Termux in the background. If Postgres stops, replication stops and Neon holds WAL. Prevent it with `termux-wake-lock` and a battery optimisation exemption for Termux. This has not been tested here.
5. Migrate both Neon projects:
   ```bash
   pnpm db:migrate                               # active Neon
   DATABASE_URL='<the other Neon>' pnpm db:migrate
   ```
   If it fails, see "If `pnpm db:migrate` fails" in 4.8.

   **Put single quotes around the URL, and start the line with a space.** A Neon URL contains `&channel_binding=require`. Without quotes, bash reads `&` as "run in the background", so `db:migrate` runs with `DATABASE_URL` from `.env` (the active Neon) and the other Neon is not touched. Check that the log shows the intended host (`Applying migrations to <host> ...`). The leading space keeps a URL with a password out of bash history when `HISTCONTROL` contains `ignorespace`. If a password did reach the history, change that role's password in Neon.

   When a table already exists but its migration is not recorded, `db:migrate` prints the NOTICE `relation "..." already exists, skipping` and records the migration. This happens for `dsar_requests` on the cold Neon.

### 4.4 H3 — First bootstrap

1. Stop the API.
2. Dry run, then bootstrap:
   ```bash
   pnpm db:mirror-bootstrap -- --dry-run
   pnpm db:mirror-bootstrap
   ```
3. Verification must say `Verdict: MATCH`:
   ```bash
   pnpm db:mirror-verify
   ```

**What local loses on bootstrap.** Bootstrap empties all 26 tables, then copies 22 again from the active Neon:
- `request_logs`, `sessions`, `verifications` and `job_leases` end up empty locally.
- Rows that exist only locally are lost too. The `legacy` sync only upserts, so rows already deleted on Neon (for example a model, package or API key) stay locally. The `legacy` sync log marks them as `drifted=[table:Δ-N]`: Δ is the Neon count minus the local count, so a negative number means local has more.
- The "local is newer" guard in bootstrap checks only `users`, `credit_ledger` and `usage_records`. Before bootstrapping, make sure the local-only rows may be lost. Their contents are still in the H2 backup.
- Timestamp precision differences (local `.294`, Neon `.294911`) come from the `legacy` sync and are not a concern. Bootstrap tidies them up.

**When Node times out connecting to Neon (`ETIMEDOUT`, IPv6 `ENETUNREACH`).** Bootstrap uses the Neon direct endpoint (without `-pooler`). Node 24 gives each IP address only 250 ms, which a phone on a slow link, or a distant Neon region, can exceed. Raise the limit with an environment variable:
```bash
NODE_OPTIONS=--network-family-autoselection-attempt-timeout=3000 pnpm db:mirror-bootstrap
```
The first bootstrap ran with this setting. The subscription itself uses Postgres's libpq, so the limit does not apply to it.

Bootstrap asks you to type the local host (`127.0.0.1`) as confirmation.

### 4.5 H4 — Turn on the replication engine

1. Make sure Telegram ops alerts still arrive, because the mirror health check reports only through Telegram. Look for a recent alert in the chat, or ask the maintainer how to trigger a test alert.
2. In the phone's `.env`, set these and leave `DB_SYNC_INTERVAL_MS=600000`:
   ```env
   DB_SYNC_ENGINE=replication
   DB_FAILOVER_ENABLED=false
   ```
3. **Rebuild the API before starting it.** When the API runs from a build (`pnpm --filter @morphic/api start` uses `dist/index.js`), `git pull` alone does not change the running code:
   ```bash
   pnpm --filter @morphic/api build
   ```
   Check that `apps/api/dist/index.js` has a new timestamp. The build runs `tsc --noEmit` and then `tsup`, and can be slow or fail on a low-memory device.
4. Start the API. The log must show both lines:
   ```text
   [db-sync] startup ... engine=replication
   [db-sync] ok kind=replication trigger=boot
   ```
5. Make one small test payment. Within seconds the payment row must exist locally. Check with `pnpm db:mirror-verify` while the site is quiet, or look the row up by ID.

H4 notes:
- After bootstrap the startup log shows `parity=CRITICAL driftedTables=4`. `CRITICAL` means the financial and catalog tables match but some operational tables differ. The four are most likely the tables that are not mirrored (see H3). This has not been checked table by table.
- When a payment arrives the log shows `[db-sync] skip kind=targeted reason=replication-engine`. That is correct: replication carries the data, not sync.
- Run the API in tmux or under a process manager. An API running in the foreground of an SSH session dies when SSH drops.

#### Rollback to `legacy`

> [!WARNING]
> **Do not just change `DB_SYNC_ENGINE` and restart.** While the subscription is active, `legacy` sync and replication both write to local. If sync saves a row first, replication can fail forever on duplicate key. In `legacy` mode the mirror health check does not run, so there is no mirror alert, while Neon may keep holding WAL. Detach the subscription first.

Rollback is possible at any time:

1. Stop the API.
2. Connect to the local database where the subscription was created (for example `morphic`) as the **Postgres superuser**, the user in `DATABASE_URL_FALLBACK_ADMIN`:
   ```bash
   psql -h 127.0.0.1 -U <superuser> -d morphic
   ```
3. Detach the subscription, one command at a time. If one errors, stop.
   ```sql
   ALTER SUBSCRIPTION morphic_mirror DISABLE;
   ALTER SUBSCRIPTION morphic_mirror SET (slot_name = NONE);
   DROP SUBSCRIPTION morphic_mirror;
   ```
4. In the SQL Editor of the **active Neon**, check the remaining slots:
   ```sql
   SELECT slot_name, active FROM pg_replication_slots WHERE slot_type = 'logical';
   ```
5. When `morphic_mirror` shows `active = false`, drop it. While it is `true`, wait and check again.
   ```sql
   SELECT pg_drop_replication_slot('morphic_mirror');
   ```
   If the initial copy was ever interrupted, there may also be a slot named `pg_<number>_sync_<number>_<number>`. Drop it the same way, only when `active = false`.
6. In the phone's `.env` set `DB_SYNC_ENGINE=legacy`, then start the API. The startup log must show `engine=legacy`.

To return to `replication`: stop the API, run `pnpm db:mirror-bootstrap` (empties local), then repeat H4.

### 4.6 H5 — Neon compute size and when to switch

1. In both Neon projects, lock the compute at **0.25 CU** (no autoscaling). Neon runs around the clock (a 60 second job plus the replication subscriber), so each project uses 6 CU-hours a day and lasts 100 ÷ 6 ≈ **16.7 days**.
2. Confirm in the console that both projects reset their quota on the **same day** (same organization and billing period).
3. **The switching window is narrow.** A 31-day month needs 186 of the 200 CU-hours available. The second project must last from the switch until the reset. So at the time of the switch the active project must have used **at least 86 CU-hours** and still be below 100 (at 100 it dies first).
   - Switch when the active project shows **88 to 96 CU-hours** used (around day 15 to 16). From day 13, check usage in the console daily.
   - Switching too early (for example at 80 CU-hours) makes the second project run out **before** the reset, so both get suspended.
4. Optional backup: prepare a **third** free Neon project that is already migrated (the Free plan allows up to 100 projects). The total becomes 300 CU-hours a month, which widens the window a lot. Use the same `db:switch-to-cold` steps.

### 4.7 Monthly switch (active Neon → local → cold Neon)

#### In short

There are three databases:

```text
 Neon A (active)  ──real-time replication──▶  Local (Postgres on the phone / Termux)
 Neon B (cold)       asleep, waiting its turn
```

- **Active Neon**: used by the web (Vercel) and the API.
- **Local**: a copy (mirror) of the active Neon. Every change on the active Neon reaches local within seconds.
- **Cold Neon**: the second Neon project. Unused until switching day.

One free Neon project's quota does not last a month, so in the middle of the month (see 4.6) the backend moves to the cold Neon. `db:switch-to-cold` copies data **from local** to the cold Neon, then points the local mirror at it. After that, the URLs on the phone and on Vercel are swapped.

```text
Before:  Neon A (active) ──▶ Local          Neon B (cold)
After:   Neon A (cold)        Local ◀── Neon B (active)
```

The next month the roles swap again.

**Always remember:**
1. **Quote URLs with single quotes** (`DATABASE_URL='postgresql://...&channel_binding=require'`). Without them bash cuts the command at `&` and it runs against the wrong database.
2. **Start a line that contains a password with a space**, so it is not saved in bash history.
3. If a step fails, **stop**. Do not jump to the next one.
4. Run the API in tmux (for example `tmux new -s api`), and run other commands in another window or SSH session.
5. Never start the API with `DB_SYNC_ENGINE=legacy` while the mirror is active.
6. Run every `pnpm` command from the repository folder.

**Switching day summary.** Details are in M1–M7 below. The site is in maintenance from M2 to M7; how long that takes has never been measured.

| Step | What to do | Expected result |
|---|---|---|
| M1 (day before) | `DATABASE_URL_COLD` in the phone's `.env`, then `pnpm db:switch-to-cold -- --prepare` | Finishes without error. The site stays live |
| M2 | Vercel: `MAINTENANCE_MODE=true`, redeploy | The site answers 503 |
| M3 | Stop the API (Ctrl+C in tmux `api`) | The API stops |
| M4 | `pnpm db:switch-to-cold -- --dry-run`, then `pnpm db:switch-to-cold` | Prints `NEXT (manual):` |
| M5 | Swap the URLs on the phone and Vercel | Maintenance still on |
| M6 | Start the API, then `pnpm db:mirror-verify` | Log shows `ok kind=replication`, then `Verdict: MATCH` |
| M7 | Turn maintenance off, then test login, balance, one API request and one checkout | All succeed |

**Terms:**
- **Subscription**: the object in local Postgres that pulls changes from Neon. It is named `morphic_mirror`.
- **Slot**: a marker on Neon that remembers how far local has read. When local is down for long, Neon keeps storing changes (WAL) for it, so storage grows.
- **CU-hour**: the unit of Neon compute quota. A 0.25 CU compute running 24 hours uses 6 CU-hours.

#### Full steps

- **M1 (day before, site stays live):**
  1. Add `DATABASE_URL_COLD=<cold>` **only** to the phone's `.env`.
  2. Prepare the cold Neon:
     ```bash
     pnpm db:switch-to-cold -- --prepare
     ```
  3. Optional, to shorten downtime: build a Vercel deployment with `DATABASE_URL=<cold>` and maintenance off, but do **not** attach it to the domain yet. At M5, promote it instead of redeploying. Try it once before relying on it.
- **M2:** on Vercel set `MAINTENANCE_MODE=true`, redeploy, confirm the site answers 503. Make no refunds until M7 is done.
- **M3:** stop the API.
- **M4:** dry run, then switch:
  ```bash
  pnpm db:switch-to-cold -- --dry-run
  pnpm db:switch-to-cold
  ```
  The dry run really does COPY the 22 tables to cold and then roll back, so cold receives the data twice in WAL/history. That is fine while the database is small. When the database size approaches half of the Neon project's storage limit, skip the dry run here.

  > [!WARNING]
  > **If the switch (without `--dry-run`) fails, do not assume cold is unchanged.** There is a known case where the data was committed to cold, yet the command reported an error and the audit report says `failed`. The output does not show whether the error happened before or after the commit.
  >
  > 1. Keep maintenance on, the API off, and **do not change any URL**.
  > 2. Fix the cause (for example the connection to local Postgres).
  > 3. Run `pnpm db:switch-to-cold` again. It empties cold before copying.
  >
  > Continue to M5 only after `NEXT (manual)` is printed. To abandon the switch, follow "Rollback before M6" below, because the local subscription may already be detached.
- **M5:** swap the URLs:
  - Phone: `DATABASE_URL=<cold>`, `DATABASE_URL_COLD=<previous active>`
  - Vercel: `DATABASE_URL=<cold>` (redeploy or promote)
- **M6:** start the API, find `ok kind=replication` in the log, then verify. The result must be `MATCH`:
  ```bash
  pnpm db:mirror-verify
  ```
- **M7:** turn maintenance off. Test login, balance, one API request and one small checkout. Check PayPal and Duitku for webhooks and refunds sent during maintenance.

**Rollback before M6:**
1. Put the old URLs back on the phone and Vercel.
2. Run `pnpm db:mirror-bootstrap`. The mirror still points at cold at this moment; bootstrap empties local and rebuilds the mirror from the active database.
3. Start the API.
4. Turn maintenance off.

The cold database holds only a copy, so it can be left as is.

`db:switch-to-cold` uses its own 3 second connection timeout. For `db:mirror-bootstrap` and `db:mirror-verify`, if the connection to Neon times out, use `NODE_OPTIONS` as in H3.

### 4.8 Migrations from now on

Schema changes are **not** replicated. Local must always accept every column Neon sends, so the order depends on the kind of change:

| Change | Migration order |
|---|---|
| **Adding** a table or column | **Local first**, then active Neon, then cold Neon |
| **Dropping** a column or table | **Active Neon first**, then local, then cold Neon. If local drops the column first, Neon still sends it and replication stops |

When local is migrated as its owner, the default privileges from H2 already give `morphic_app` access to new tables. When another role runs the migration, repeat the `GRANT` from H2.

A **new table** must have a primary key and must be added to `SYNC_PLAN` (otherwise `unknown-table` blocks the mirror commands). To mirror a new table **without** recopying everything (a recopy uses Neon egress from the 5 GB monthly limit):

1. Migrate local, then the active Neon.
2. On the active Neon:
   ```sql
   ALTER PUBLICATION morphic_mirror ADD TABLE public.<new_table>;
   ```
3. On local, as superuser (only the new table is copied):
   ```sql
   ALTER SUBSCRIPTION morphic_mirror REFRESH PUBLICATION;
   ```
4. Run `pnpm db:mirror-verify` while the site is quiet.

The publication on the cold Neon is updated automatically by the next `pnpm db:switch-to-cold -- --prepare`.

#### If `pnpm db:migrate` fails

`db:migrate` passes the URL to the postgres-js driver as it is, including `channel_binding=require`. If the error mentions `channel_binding` or an unknown parameter, rerun **that command only** with a URL that:

- has no `&channel_binding=require`, and
- uses `sslmode=verify-full` instead of `sslmode=require` (Neon's recommendation when channel binding is not used).

```bash
DATABASE_URL='<edited Neon URL>' pnpm db:migrate
```

`.env` does not need to change, because shell variables are not overridden by `.env`. Do not change `cli-migrate.ts` for this.

### 4.9 Environment variables

| Variable | Where | Default | Purpose |
|---|---|---|---|
| `DB_SYNC_ENGINE` | Phone | `legacy` | `replication` turns off the old sync job and turns on the mirror health check |
| `DB_FAILOVER_ENABLED` | Phone | on when a fallback is set | Must be `false` with `replication` (a single write to local breaks replication) |
| `DATABASE_URL_FALLBACK_ADMIN` | phone `.env` only | unset | Local superuser URL, used only by the mirror CLI |
| `DATABASE_URL_COLD` | phone `.env` only | unset | Target of `db:switch-to-cold`. Never on Vercel |
| `DB_SYNC_INTERVAL_MS` | Phone | `600000` | Unchanged; now sets the mirror health check interval |

### 4.10 BLOCKED reasons and failures

The API health check writes `[db-sync] BLOCKED reason=...` or `[db-sync] FAIL kind=replication` to the log. The mirror CLI writes `[db-mirror] blocked reason=...`.

| Reason / message | Meaning | Fix |
|---|---|---|
| `no-subscriber` | The active Neon has no `morphic_mirror` slot | `pnpm db:mirror-bootstrap` |
| `FAIL kind=replication` "subscriber disconnected" | Local is not connected (phone offline, Postgres down, apply error) | Check the local Postgres log. If offline for more than about 40 hours, bootstrap |
| `FAIL kind=replication` "replication stalled" | WAL is waiting but the confirmed position did not move between two checks: the local apply worker keeps failing | Check the apply error in the local Postgres log (often duplicate key or schema mismatch). Fix it, or bootstrap |
| `FAIL kind=replication` "slot has no confirmed position" | The slot exists but has never received a confirmation | Make sure the local subscription is enabled. If it stays, bootstrap |
| `FAIL kind=replication` "replication lag … exceeds" | Local stopped applying changes (often a schema mismatch). Neon keeps WAL, which grows towards the storage limit | Check the apply error in the local Postgres log and fix the schema order (4.8). If it cannot be fixed, bootstrap |
| `wal-level-not-logical` | Logical replication is not enabled on that Neon | Enable it in the Neon console (H0) |
| `slot-in-use` | Tried to drop a slot a subscriber still uses | Detach first. Never drop the slot by hand |
| `initial-sync-timeout` | The bootstrap initial copy did not finish within 10 minutes | Check the local Postgres log, then bootstrap again |
| `unknown-table` / `missing-table` | The schema differs from `SYNC_PLAN` | Migrate; add the new table to `SYNC_PLAN` |
| `migration-mismatch` | Source and destination migrations differ | `pnpm db:migrate` on the side that is behind |
| `clone-verify-failed` | The hash did not match after COPY; it was rolled back | Report it; do not switch |
| `postgres-too-old` | Local Postgres is older than version 13 | Upgrade local Postgres |
