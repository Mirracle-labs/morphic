# Workflow: manage model pools

Review pool prices, member models, real costs and margins, then change pool settings or the
IDR/USD cost rate through the admin page. The pool report is read-only.

**AI boundary:** an assistant may run the read-only report and propose numbers, but it never writes
pool settings, member assignments or the IDR/USD rate to production. The account owner makes the
change in `/admin/pools`.

## Inputs

- Access to `pnpm db:pool-report` on a machine with the project's `.env` database connection (or fresh
  numbers copied from the admin page)
- An admin account with `finance:read` to view `/admin/pools`, `catalog:write` to create/edit pools,
  and `finance:write` to change the IDR/USD rate
- A pricing question, for example: "Does this pool still leave margin after the provider cost change?"

## Steps

### 1. Read the current numbers

```bash
pnpm db:pool-report                    # tables, last 7 days
pnpm db:pool-report --days 30 --json   # JSON, last 30 days
```

The report is a SELECT-only snapshot of:

- Rate settings: stored `idr_per_usd` and `cost_fx_rate`.
- Each pool's settings: slug, prices (including cached input price; empty/same as input), margin floor (`bps`), floor on/off, status and routing limits.
- Members: pinned model price, pool price, cached price, effective upstream cost (input/output and
  cached), margin per rate (`credits` and `%`), and flags. A pool-entry input/output cost override
  applies only when both columns are set; an entry with exactly one set counts as unknown (not model
  fallback), and an entry with both empty falls back to the model input/output cost. Cached upstream
  cost follows that override (entry cached, null = entry input) or the model cached cost (null = model
  input); an entry cached override on an incomplete input/output override is ignored only when the
  model sets all three costs, otherwise the member is unknown. Flags mean:
  - `cost above pool price`: effective input or output cost is higher than the price the pool charges.
  - `cost above floor`: with the floor enabled, effective input or output cost is above
    `pool price × (1 − margin_floor_bps / 10000)`.
  - `cached cost above limit`: effective cached cost is above the pool cached input price (or pool
    input price when empty) with the same floor rule.
  - `no cost set`: effective cost (including cached input) is unknown, so margin cannot be checked.
- Usage totals per pool and per member for the selected window: requests, revenue (`credits`),
  upstream cost, unknown-cost row count, margin, and each member's actual share of requests. The
  actual share uses these selected-period usage rows; the router share cap counts successful or
  partial serves in 5-minute buckets over each pool's `share_window_minutes` in Redis (or bounded
  in-memory state), so the admin share is close but not identical when the selected period differs,
  error rows exist, or Redis state is unavailable.
- The latest 100 pool requests per pool with charge, recorded upstream cost, margin and
  pinned-model price equivalent. Unknown upstream cost and margin display as `—`.
- Unbilled loss: global across all requests in the window — status `error` requests charged 0
  credits that recorded upstream cost > 0 (`count` and sum in `credits`). Successful unlimited-pass
  requests are not counted. The report also shows the same figure scoped to each pool
  (`pool_id = <pool>`).

Effective member cost is the worst-case across enabled provider entries; if ANY enabled entry has
unknown cost (half-set columns, or both empty with no model cost), the member is `no cost set`.
Compare pool price with cost per rate rather than assuming the whole margin comes from one side.

On the admin page, `/admin/pools` shows the same report with a period selector (24 hours, 7 days,
30 days, all time) using `apps/web/src/app/admin/api-keys/period.ts`.

### 2. Propose the change with numbers

Write down the current value, the proposed value, and the effect on the member flags and margin. For
example: "Raise the flash pool input price from 1,000 to 1,200 credits / 1M; the expensive member leaves
the cost-above-floor flag; expected input margin rises from X% to Y%." If the change affects a member
with `no cost set`, state that its cost is unknown.

### 3. Make the change in `/admin/pools`

1. Sign in as an admin and open `/admin/pools`.
2. To create a pool, fill **Create a pool** and save. The slug auto-generates from Display name,
   stays editable, and must not match any model Public Model ID after normalization.
3. To edit a pool, open **Edit pool settings**, change the fields and save. Changing the slug or
   input/output credits asks for confirmation; direct model IDs keep their own prices.
4. To pause a pool, use **Deactivate** and confirm. **Activate** turns it back on. **Delete** only works
   when no models belong to the pool; move members to another pool or "No pool" first.
5. To change the IDR/USD rate: enter the new whole number in **IDR/USD rate**, click **Preview cost
   changes**, review every stored model and pool-entry cost row (old → new), then click **Update rate**
   and confirm. Preview is available with `finance:read`; **Update rate** requires `finance:write`.
   Saving rescales every stored model and pool-entry provider cost (input, output and cached input) by `new rate / cost_fx_rate`, updates both
   settings, and writes an audit row. Saving the same value twice is a no-op.
6. Wait up to 30 seconds for the API to pick up pool/rate changes. Pages revalidate immediately.

Pool settings are stored in `model_pools` (`packages/db/src/schema.ts`); rate updates and rescaling run
in the `updateIdrPerUsd` server action (`apps/web/src/lib/admin-actions/pools.ts`).

### 4. Check after the change

Re-run `pnpm db:pool-report` (or refresh `/admin/pools`) and confirm the new prices/settings, member
flags, and that the report shows no unexpected `no cost set` or `cost above floor` members. Check the
audit log for the create/update/deactivate/delete or rate action.

## Output

- Updated pool settings or rate in the database, with an admin audit row.
- A fresh report showing the new pool price, cost flags and expected margin; the rate preview row
  list shows exactly which stored costs changed.
- If an assistant helped, a written proposal with old and new numbers; the owner made the change in
  `/admin/pools`.

## Check

```bash
pnpm db:pool-report --json
pnpm check:docs
```

The report runs successfully and its pools, member flags, totals, unbilled loss and rates match the
admin page (allowing for the period chosen on the page). `pnpm check:docs` passes.
