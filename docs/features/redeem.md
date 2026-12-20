# Feature: redeem codes

A signed-in user exchanges a code for credits or a package. Codes come from two places: an admin creates them in the dashboard, or a paid gift card purchase mints one.

## Entry points

- `POST /v1/redeem`, mounted in `apps/api/src/routes/redeem.ts#redeem`.

## Read in this order

1. `apps/api/src/routes/redeem.ts#redeem`: body limit, origin check, session, refusal of API-key-derived sessions and rate limit.
2. `apps/api/src/handlers/redeem.ts#handleRedeem`: lookup, expiry, then one transaction for the gift payment check, the counter, the redemption row and the reward.
3. `packages/db/src/billing.ts#grantPackage`: how a package reward is delivered. Also `packages/db/src/billing.ts#grantCredits` and `packages/db/src/billing.ts#grantEntitlement`. (Pool requests fund only from model-agnostic packs/balance, not model-bound redeem entitlements; see [pools.md](pools.md).)
4. `packages/db/src/schema.ts#redeemCodes` and `packages/db/src/schema.ts#redemptions`: columns and the unique indexes.

## Rules that must not break

| Rule | Guarded by |
|---|---|
| The counter bump, the redemption row and the grant commit or roll back together | no test |
| The counter bump is conditional, so concurrent requests cannot pass `maxRedemptions` | `apps/api/test/routes/security.test.ts`, "H4: max_redemptions is not exceeded under concurrency" |
| One redemption per user per code (unique index; a violation returns 409) | `apps/api/test/routes/security.test.ts`, "double redemption by same user returns 409" |
| A code with nothing to grant is not consumed | no test |
| A gift code is redeemable only while its payment is `paid`, read inside the redeem transaction under a share lock | `apps/api/test/routes/payments.test.ts`, "Gift card: a redeem arriving while a dispute is still committing waits for it and is refused" |
| A gift code whose payment was refunded, even in part, is not redeemable (a partial refund leaves the status `paid`) | `apps/api/test/routes/payments.test.ts`, "Gift card: a partially refunded payment blocks the code although the payment stays paid" |
| A code an admin disabled stays disabled until an admin enables it, whatever its payment does | `apps/api/test/routes/payments.test.ts`, "Gift card: an admin disable survives a dispute that is resolved back to paid" |
| Sessions derived from an API key cannot redeem | `apps/api/test/routes/security.test.ts`, "H7: key-derived session can read but cannot mint keys, redeem, or pay" |
| Redeem attempts are rate limited, keyed on the user | `apps/api/test/routes/security.test.ts`, "H3: redeem endpoint throttles rapid attempts" (shows a limit exists, not what it is keyed on) |
| A code is upper-cased, then matched as typed or with the `MP-` prefix added | `apps/api/test/openapi/phase6-redeem.test.ts`, "5. Functional Redemption" (input without the prefix) |
| The fallback database sync is scheduled only after the transaction commits | no test |

## Hidden links

Code outside the two redeem files that writes or reads the same data.

- **Gift cards mint codes.** `apps/api/src/handlers/payments.ts#insertPayment` stores the gift card row, and `packages/db/src/billing.ts#processPaymentSuccess` creates the code once the payment is paid. `apps/api/test/routes/payments.test.ts`, "Gift card", covers minting and freezing. It inserts the gift card row itself, so it does not cover `apps/api/src/handlers/payments.ts#insertPayment`.
- **Gift card checkout and PayPal minimum.** Gift card purchases use the same checkout pricing and eligibility path (`apps/web/src/app/dashboard/redeem/redeem-view.tsx`, `apps/web/src/app/dashboard/billing/checkout-modal.tsx`, `apps/web/src/lib/billing-format.ts#resolveCheckoutQuote`). Packages below PayPal's fee-inclusive minimum (`isPaypalEligiblePackage` in `packages/shared/src/credits.ts`) are QRIS-only, and `apps/api/src/handlers/payments.ts#handlePaypalCreateOrder` refuses order creation with `400 paypal_below_minimum` (`apps/api/test/routes/payments.test.ts`, "PayPal /paypal/create-order rejects packages below the $5.00 minimum").
- **`active` is the admin's switch.** Payment changes never write it: `apps/api/src/lib/payments/payment-state.ts#transitionPayment` leaves codes alone, and `apps/api/src/handlers/redeem.ts#handleRedeem` reads the payment instead. A code that reads `active` may still be unusable because of its payment; the admin page shows that case.
- **Admins write codes from the dashboard, not through this API:** `apps/web/src/lib/admin-actions/codes.ts#createRedeemCodes` and `apps/web/src/lib/admin-actions/codes.ts#toggleRedeemCode`. The toggle writes the value its form sends; it has no automated test. Dashboard writes do not schedule a targeted sync.
- **The dashboard redeems through this API only:** `apps/web/src/lib/actions.ts#redeemCodeDirect`. It keeps its own lockout for unknown codes.
- **Fallback database:** `apps/api/src/lib/db-sync/db-sync-queue.ts#scheduleTargetedSync`, then `packages/db/src/sync.ts#syncTargetedToFallback`. The full sync covers these tables through `packages/db/src/sync-plan.ts#SYNC_PLAN`.
- **Readers, check them when columns change:** `apps/api/src/handlers/account.ts#handleExportData`, `apps/api/src/lib/notify.ts#notifyPaymentPaid`, `apps/web/src/lib/admin-actions/packages.ts#deletePackage`, `apps/web/src/lib/actions.ts`, `apps/web/src/lib/notifications.ts`, `apps/web/src/app/admin/codes/page.tsx`, `apps/web/src/app/admin/packages/page.tsx` and `apps/web/src/app/admin/transactions/query.ts`.

## Check

Local Postgres must be running. The test script only accepts a local database whose name ends in `_test`.

```bash
DATABASE_URL_FALLBACK= bash apps/api/scripts/test-local.sh test/openapi/phase6-redeem.test.ts test/routes/security.test.ts test/routes/payments.test.ts test/routes/paypal-post-payment.test.ts
pnpm check:docs
pnpm typecheck
```
