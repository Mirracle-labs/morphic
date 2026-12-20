# Morphic Payment Operator Runbook (Post-Payment & Exception Handling)

This runbook guides operators on managing payment exceptions, refunds, chargebacks, and discrepancies across Morphic's payment gateways (PayPal & Duitku).

---

## 1. System Alert Handling Matrix

| # | Alert / Situation | System State (Automatic) | Operator Action Required |
|---|---|---|---|
| **A** | **Refund**<br>`PAYMENT.CAPTURE.REFUNDED` | - If full refund: `payments.status = 'refunded'`<br>- If partial refund: `payments.status` stays `'paid'`, `payments.refunded_amount_minor_units` incremented.<br>- Account is **NOT** frozen automatically. | **Claw back credits manually** via the Admin Credit Adjustment tool with a **negative** amount.<br>`refunded_amount_minor_units` is the running total of all refunds, so subtract what you already took back for this payment:<br>$$\text{Clawback now} = \text{round}\left(\frac{\text{payments.credits} \times \text{refunded\_amount\_minor\_units}}{\text{payments.amount\_cents}}\right) - \text{already clawed back}$$<br>**PayPal fee pass-through (payments created since commit `609d4bb`):** `payments.amount_cents` (USD cents) is stored fee-inclusive (`apps/api/src/handlers/payments.ts:466`, `:489`; built by `packagePriceUsdCents` / `addPaypalFeeCents` in `packages/shared/src/credits.ts:191-193`, `:211-217`), so the proportional formula uses the fee-inclusive total: a full capture refund (`refunded_amount_minor_units = amount_cents`) claws back 100% of credits, while refunding only the pre-fee price gives a clawback below 100% (ratio `refunded_amount_minor_units / amount_cents`). Earlier PayPal payments do not include this fee.<br>**Balance behavior:** The adjustment path **can drive balances negative** (`packages/db/src/billing.ts`; no non-negative constraint on `balances.credits`).<br>The adjustment is not linked to the payment, so note per payment what you took back (payment ID, amount, date).<br>**Token pack or unlimited pass** (`packages.kind` is not `balance`): the purchase added no credits, so do **not** subtract any. [Revoke the entitlement](#revoking-an-entitlement) instead; there is no admin page for this.<br>**Gift card purchase:** the buyer received no credits, so subtract none from the buyer. After any refund, even a partial one, the unused code can no longer be redeemed. Ask a developer before changing anything. |
| **B** | **Reversal / Dispute Opened**<br>`PAYMENT.CAPTURE.REVERSED`<br>`CUSTOMER.DISPUTE.CREATED` | - `payments.status = 'disputed'`<br>- `users.suspended = true`<br>- Session API routes (checkout, redeem, keys, account) return HTTP 403 `account_suspended`; the web dashboard itself is not fully blocked. API keys are rejected the same way, after at most 30 seconds (`API_KEY_AUTH_CACHE_TTL_MS`). | **Do NOT unsuspend the user.**<br>Log into PayPal Resolution Center, review dispute reason, and submit evidence (audit logs from `usage_records` and `request_logs`). |
| **C** | **Dispute Won (Seller Favor)**<br>`CUSTOMER.DISPUTE.RESOLVED` (Seller or `CANCELED_BY_BUYER`) | - `payments.status = 'paid'`<br>- Account remains **`suspended = true`** (no auto-unfreeze). | Review transaction history in Admin Dashboard (`/admin/users`).<br>If the account is in good standing and dispute is settled, unsuspend the user manually via `/admin/users` (toggle suspension button). |
| **D** | **Dispute Lost (Buyer Favor)**<br>`CUSTOMER.DISPUTE.RESOLVED` (Buyer favor) | - `payments.status = 'refunded'`<br>- `payments.refunded_amount_minor_units = payments.amount_cents`<br>- Account remains **`suspended = true`**. | 1. Take back what the purchase delivered, minus what was already taken back: credits (formula in **A**), or the entitlement for a token pack or unlimited pass.<br>2. Evaluate fraud risk before deciding whether to unsuspend or keep permanently suspended. |
| **E** | **Payment Needs Review**<br>`needs_review` | - `payments.status = 'needs_review'`<br>- Late `COMPLETED` webhooks return HTTP 200 without crediting.<br>- **Never paid** (`paid_at` is empty): nothing was delivered. Causes: amount or currency mismatch, order binding mismatch, capture already refunded while the row was open.<br>- **Was paid** (`paid_at` is set): the purchase **was already delivered** (credits, an entitlement or a gift code); a refund that could not be verified moved the row here. | **Check `paid_at` and the gateway dashboard first.**<br>**Never paid, funds settled, mismatch benign, and the gateway shows no refund of any amount:** run SQL Template E1. It grants the credits itself, so **do not** also add credits in Admin.<br>**Never paid, invalid:** leave the row in `needs_review` (see E2).<br>**Was paid:** do not grant anything. Handle the refund as in **A**, then set the status with SQL Template E3.<br>*Note:* `processPaymentSuccess` deliberately **rejects** `needs_review`, so these rows are **never** auto-credited. |
| **F** | **Open Payment >24h & Gateway Unreachable** | - Payment remains in its current open state (`pending`, `pending_paypal`, `capturing`).<br>- Not marked `expired`.<br>- Alert sent at most once per 24 hours per payment. | Check PayPal/Duitku status manually.<br>If the gateway is down, await recovery. Once reachable, the reconcile job or incoming webhook will automatically credit the payment. |
| **G** | **Unmatched Refund / Dispute Event** | - Event recorded in `payment_events` with `payment_id = NULL`.<br>- User account and balances are **not touched**. | 1. Find the PayPal capture ID or order ID from the alert payload in PayPal Dashboard.<br>2. Match with user payment manually.<br>3. If legitimate, perform credit adjustment and update account status manually. |
| **H** | **Dispute Resolved with Unrecognized Outcome** | - Payment remains `disputed`.<br>- Account remains `suspended = true`.<br>- Alert dispatched for human review. | Check outcome details in PayPal Resolution Center. Resolve manually via Admin Dashboard. |

---

## 2. Read-Only SQL: Payments Needing Attention

Run this query daily or upon alert notification to inspect payments requiring operational intervention:

```sql
-- Payments Needing Operator Attention
SELECT 
  p.id AS payment_id,
  p.user_id,
  u.email AS user_email,
  p.provider,
  p.status,
  p.currency,
  p.amount_cents,
  p.credits,
  p.capture_id,
  p.external_id,
  p.created_at,
  p.reconcile_checked_at,
  p.refunded_amount_minor_units
FROM payments p
INNER JOIN users u ON u.id = p.user_id
WHERE 
  p.status IN ('needs_review', 'disputed')
  OR (
    p.status IN ('pending', 'pending_paypal', 'capturing')
    AND p.created_at < NOW() - INTERVAL '24 hours'
  )
ORDER BY p.created_at DESC;
```

---

## 3. SQL Action Templates for `needs_review`

### Template E1: Approve a legitimate credit top-up in `needs_review`
Use this **only** after confirming in the gateway dashboard that the funds arrived and the mismatch was benign. It is one statement: the payment is marked paid and the credits are granted together, or nothing happens. Running it again grants nothing.

```sql
WITH approved AS (
  UPDATE payments p SET status = 'paid', paid_at = NOW(), reconcile_checked_at = NOW()
  WHERE p.id = '<PAYMENT_UUID>' AND p.status = 'needs_review' AND p.paid_at IS NULL
    AND p.refunded_amount_minor_units = 0
    AND NOT EXISTS (SELECT 1 FROM gift_cards g WHERE g.payment_id = p.id)
    AND NOT EXISTS (SELECT 1 FROM packages k WHERE k.id = p.package_id AND k.kind <> 'balance')
  RETURNING p.id, p.user_id, p.credits
), ledger AS (
  INSERT INTO credit_ledger (user_id, entry_type, amount, source_type, reference)
  SELECT user_id, 'purchase', credits, 'balance', 'payment:' || id FROM approved
  RETURNING user_id, amount
)
INSERT INTO balances (user_id, credits)
SELECT user_id, amount FROM ledger
ON CONFLICT (user_id) DO UPDATE SET credits = balances.credits + EXCLUDED.credits, updated_at = NOW()
RETURNING user_id, credits;
```

It returns the user and the new balance. **No row returned means nothing was changed**: the payment is not in `needs_review`, it was already paid once (`paid_at` is set), a refund is recorded on it, or it is a token pack, an unlimited pass or a gift card. Those three are delivered differently and have no SQL template here; ask a developer. An error naming `ledger_purchase_reference_unique` also means nothing changed: the credits were already granted.

### Template E2: Reject an invalid payment
Run no SQL. Keep the payment in `needs_review`, which is never credited automatically, and record the reason in your own notes.

Do **not** set it to `failed`: `failed` is still a payable state, so a late valid completion or a capture retry would credit it.

### Template E3: Close a refund review on a payment that was already paid
Run this only after checking the refunded total in the gateway and taking back the credits or entitlement. `<REFUNDED_TOTAL>` is the total refunded so far, in the payment currency's minor units (the same unit as `amount_cents`). For a gift card it only closes a full refund. Otherwise leave the row in `needs_review` (the code cannot be redeemed while the payment is not `paid`) and ask a developer.

```sql
UPDATE payments
SET
  status = CASE WHEN <REFUNDED_TOTAL> >= amount_cents THEN 'refunded' ELSE 'paid' END,
  refunded_amount_minor_units = <REFUNDED_TOTAL>,
  reconcile_checked_at = NOW()
WHERE id = '<PAYMENT_UUID>' AND status = 'needs_review' AND paid_at IS NOT NULL
  AND (<REFUNDED_TOTAL> >= amount_cents
       OR NOT EXISTS (SELECT 1 FROM gift_cards g WHERE g.payment_id = payments.id))
RETURNING id, status, refunded_amount_minor_units;
```

### Revoking an entitlement

```sql
SELECT id, package_id, allowance, remaining, status, expires_at
FROM entitlements WHERE user_id = '<USER_UUID>' AND status = 'active';

UPDATE entitlements SET status = 'revoked'
WHERE id = '<ENTITLEMENT_UUID>' AND user_id = '<USER_UUID>';
```

---

## 4. Duitku / QRIS Refund Procedure (Manual)

Duitku **does not** provide an automated refund webhook for QRIS or Virtual Account payments.

1. **Verify Customer Request:** Match customer invoice ID (`morphic-...`) in Duitku Merchant Portal.
2. **Execute Refund:** Perform bank transfer / refund directly from company bank account or via Duitku Disbursement portal if configured.
3. **Claw Back Credits** (balance top-ups only; for a token pack or unlimited pass, [revoke the entitlement](#revoking-an-entitlement) and subtract no credits):
   - Go to Admin Dashboard: `/admin/users`
   - Search for user email
   - Enter negative credit amount in the **Adjust Credits** form:
     $$\text{Deduction} = -(\text{payment.credits})$$
   - Submit form. Verify user's updated balance in `/admin/users`.
   - **Gift card payments:** the buyer never received credits, so take nothing from the buyer. Once the payment is `refunded` the code can no longer be redeemed; if it already was, claw back from the user who redeemed it.
4. **Update DB Record:**
   ```sql
   UPDATE payments 
   SET 
     status = 'refunded', 
     refunded_amount_minor_units = amount_cents 
   WHERE id = '<PAYMENT_UUID>' AND status = 'paid';
   ```

---

## 5. Pre-Go-Live Database Inspection & Test Data Cleanup

> [!WARNING]
> **NEVER run blind wildcard deletes like `WHERE external_id LIKE 'temp:%'`.**
> In Morphic's live PayPal checkout flow, every pending transaction is temporarily saved as `temp:${idempotencyKey}` while contacting the PayPal REST API. Deleting `temp:%` will break real transactions currently in-flight.

### Fixture-Derived Query (Test Data Identification)
Test fixtures in our automated test suite consistently generate predictable user emails and package names (`@test.local`, `@test.dev`, `tester-%`, `sec-user-%`, `T7 Package %`, etc.).

Use these queries to inspect and safely purge leftover automated test artifacts:

```sql
-- 1. Inspect mock/test payments created by test runners:
SELECT p.id, p.user_id, u.email, p.provider, p.external_id, p.amount_cents, p.currency, p.status, p.created_at
FROM payments p
JOIN users u ON p.user_id = u.id
WHERE u.email LIKE '%@test.local'
   OR u.email LIKE '%@test.dev'
   OR u.email LIKE 'tester-%'
   OR u.email LIKE 'test-user-%'
   OR u.email LIKE 'sec-user-%'
ORDER BY p.created_at DESC;

-- 2. Inspect mock/test packages created during integration tests:
SELECT id, name, price_cents, currency, status, credit_allowance
FROM packages
WHERE name LIKE 'T7 Package %'
   OR name LIKE 'USD Package %'
   OR name LIKE 'IDR Package %'
   OR name LIKE 'pkg-%'
ORDER BY created_at DESC;

-- 3. Deactivate test packages rather than hard-deleting (preserves FK constraints):
UPDATE packages
SET status = 'inactive'
WHERE (name LIKE 'T7 Package %' OR name LIKE 'USD Package %' OR name LIKE 'IDR Package %')
  AND status = 'active';
```
