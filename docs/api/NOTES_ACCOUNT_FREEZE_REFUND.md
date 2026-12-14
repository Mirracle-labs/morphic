# Note: account freeze and credit withdrawal on refund

Status: **postponed, not implemented** (recorded 2026-11-25).

## What already exists

- The `users.suspended` column. A suspended account is rejected with 403 `account_suspended` in `apps/api/src/middleware/auth.ts` (API keys) and `session-auth.ts` (session routes such as checkout, redeem and keys).
- `suspendUser()` in `apps/api/src/lib/payments/payment-state.ts` and the `notifyAccountSuspended` email in `notify.ts`.
- A suspend/unsuspend button on the admin users page, with an audit record.
- A PayPal dispute or reversal suspends the account automatically. An ordinary refund only sends an alert.
- A gift card code is rejected on redeem while its payment is not `paid`, or once any part of it has been refunded. Payment changes do not touch the admin switch `redeem_codes.active`.

## Decisions

1. For balance credit purchases, credits are withdrawn in proportion to the refunded amount.
2. The balance must not go negative. If there are not enough credits left, take what there is and suspend the account until an admin checks it.
3. A refund with a mismatched currency or amount still goes to manual review.
4. On a dispute, credits are withdrawn only when the buyer wins.
5. Staged rollout: `off`, `shadow` (compute and alert only), then `on`.

## Technical requirements

- Balance purchases are traced through the `purchase` ledger entry with reference `payment:<id>`.
- A withdrawal uses a negative `refund` ledger entry with a unique reference (`ledger_refund_reference_unique`).
- Several partial refunds are counted cumulatively, and a repeated webhook does not withdraw again.
- The payment status, the credit withdrawal and the suspension happen in one transaction.

## Stays manual

- Token packs and unlimited passes: `entitlements` does not store a payment ID, so this needs a migration.
- A gift card that was already used or partially refunded.
- Duitku refunds.

## Risks

- The balance is pooled, so credits from a redeem or another top-up can be taken too.
- A goodwill refund could suspend a user who did nothing wrong.
- The API key cache lasts 30 seconds by default, and requests already running are not cut off.
- The web dashboard does not yet block suspended users completely.
- The reason for a suspension is not stored on the account.

## Interim procedure

1. A refund alert arrives.
2. The admin withdraws credits manually with `admin_adjustment`.
3. The admin suspends the account if needed.
