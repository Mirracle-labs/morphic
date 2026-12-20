# Feature: catalog model and provider deletion

An admin with `catalog:write` previews impact and deletes a model or upstream provider without breaking active user entitlements, in-flight reservations, open payments, unredeemed gift cards, or implicit `ON DELETE CASCADE` on primary models.

## Entry points

- `apps/web/src/lib/admin-actions/models.ts#getModelDeletePreview`, `apps/web/src/lib/admin-actions/models.ts#deleteModel`, `apps/web/src/lib/admin-actions/models.ts#deactivateModel`.
- `apps/web/src/lib/admin-actions/providers.ts#getProviderDeletePreview`, `apps/web/src/lib/admin-actions/providers.ts#deleteProvider`.
- Admin dialogs in `apps/web/src/app/admin/models/models-table.tsx#ModelsTable` and `apps/web/src/app/admin/providers/providers-client.tsx#ProvidersClient`.

## Read in this order

1. `packages/db/src/catalog-delete.ts#previewModelDelete` and `packages/db/src/catalog-delete.ts#deleteModelSafe`: preview counts, blockers, required consents, row lock, and single-transaction execution.
2. `packages/db/src/catalog-delete.ts#previewProviderDelete` and `packages/db/src/catalog-delete.ts#deleteProviderSafe`: per-model reassign vs delete decisions, pool cleanup, and cascade guard.
3. `packages/db/src/schema.ts#models`, `packages/db/src/schema.ts#modelProviderPool`, `packages/db/src/schema.ts#entitlements`, `packages/db/src/schema.ts#packages`, `packages/db/src/schema.ts#redeemCodes`, `packages/db/src/schema.ts#giftCards`.
4. `apps/web/src/lib/admin-actions/models.ts#deleteModel` and `apps/web/src/lib/admin-actions/providers.ts#deleteProvider`: permission checks, localized messages, audit log entries, and cache revalidation.

## Rules that must not break

| Rule | Guarded by |
|---|---|
| Active non-expired entitlements (both limited and unlimited) block model deletion so a model-scoped allowance never becomes an all-model allowance via `ON DELETE SET NULL` | `packages/db/test/catalog-delete.test.ts`, "blocker: active non-unlimited entitlement blocks model delete and never turns into an all-model allowance" and "blocker: active unlimited entitlement blocks model delete" |
| Already-expired entitlements still marked active are transitioned to `expired` before the model row is deleted | `packages/db/test/catalog-delete.test.ts`, "expired entitlement does not block delete and is marked expired so it never becomes an active general allowance" |
| In-flight reservations (`reserved`), open package payments (`pending`, `pending_paypal`, `capturing`), recent (<24h) `failed`/`expired` payments on `unlimited` packages (which `packages/db/src/billing.ts#processPaymentSuccess` can still rescue), and unredeemed non-refunded gift card codes (`disputed` still blocks) block model deletion | `packages/db/test/catalog-delete.test.ts`, "blocker: active reservation", "blocker: open payment", "blocker: recent (<24h) failed/expired payment for unlimited package", and "gift card with refunded payment does not block delete, while disputed payment still blocks" |
| Model package rows are locked `FOR UPDATE` inside the delete transaction before counting open payments/codes so concurrent checkouts cannot slip in | no test |
| Active packages and active non-gift redeem codes require explicit consent before deletion and are deactivated atomically with the delete | `packages/db/test/catalog-delete.test.ts`, "consent required: active packages and active non-gift redeem codes reject delete until explicitly approved" |
| Pool entries are removed before the model or provider row; usage records, reservations, request logs, and ledger entries are never deleted | `packages/db/test/catalog-delete.test.ts`, "successful model delete removes pool entries, deactivates packages/codes, and preserves billing & usage history" |
| Deleting a provider requires an explicit move (to an existing pool entry) or delete decision for every primary model, rolls back atomically on any blocker/error (building the failure preview only after rollback), and never deletes models via implicit cascade | `packages/db/test/catalog-delete.test.ts`, "deleteProviderSafe refuses implicit cascade, validates reassign target, and atomically handles reassign vs delete" |
| Server actions require `catalog:write` and write an audit row recording affected pool entries, packages, codes, and reassigned/deleted models | no test |

## Hidden links

- **Entitlement funding lookup:** `packages/db/src/billing.ts#pickSource` treats `entitlements.modelId IS NULL` (when `unlimited = false`) as valid for all models, which is why active model entitlements must block deletion. Pool requests pass `modelAgnosticOnly` through `packages/db/src/billing.ts#reserve`, so model-bound passes/entitlements cannot fund them; see [pools.md](pools.md).
- **Package granting:** `packages/db/src/billing.ts#grantPackage` throws on `unlimited` packages without a model, so open payments and active packages must be blocked or deactivated.
- **Redeem flow:** `apps/api/src/handlers/redeem.ts#handleRedeem` redeems package codes regardless of `packages.status`, so non-gift codes referencing any package of the model must also be disabled.
- **Package deletion conventions:** `apps/web/src/lib/admin-actions/packages.ts#deletePackage` shares the same bilingual blocker-list formatting style.
- **Package admin actions:** `apps/web/src/lib/admin-actions/packages.ts#savePackage` rejects an unlimited-pass package when `multiplier(m.out) > UNLIMITED_MAX_OUTPUT_MULTIPLIER` (`packages/shared/src/credits.ts#UNLIMITED_MAX_OUTPUT_MULTIPLIER`); `fmtMultiplier` only formats the error text so sub-1x models do not display as `0x`. This guard is separate from `deletePackage` and does not change deletion blockers.

## Check

Local Postgres must be running and `DATABASE_URL` must point to a local `*_test` database.

```bash
DATABASE_URL_FALLBACK= bash apps/api/scripts/test-local.sh ../../packages/db/test/catalog-delete.test.ts
pnpm check:docs
pnpm typecheck
```
