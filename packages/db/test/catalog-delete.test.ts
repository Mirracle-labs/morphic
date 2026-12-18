// Real-DB tests for safe model and provider deletion. Run against the test DB only:
//   DATABASE_URL_FALLBACK= bash apps/api/scripts/test-local.sh ../../packages/db/src/catalog-delete.test.ts
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { eq, inArray } from 'drizzle-orm';
import { db } from '../src/index.ts';
import * as s from '../src/schema.ts';
import { grantCredits, reserve, settle, InsufficientCreditsError } from '../src/billing.ts';
import {
  previewModelDelete,
  deleteModelSafe,
  previewProviderDelete,
  deleteProviderSafe,
} from '../src/catalog-delete.ts';

if (process.env.ALLOW_TEST_DB_WRITE !== '1' || !/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL ?? '')) {
  throw new Error('refusing to run: needs ALLOW_TEST_DB_WRITE=1 and a local DATABASE_URL');
}

const run = `cdel-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const made = {
  users: [] as string[],
  providers: [] as string[],
  models: [] as string[],
  packages: [] as string[],
  codes: [] as string[],
  payments: [] as string[],
};

function uid(label: string): string {
  return `${run}-${label}-${Math.random().toString(36).slice(2, 7)}`;
}

async function makeUser(label = 'u') {
  const tag = uid(label);
  const [user] = await db.insert(s.users).values({ email: `${tag}@cdel.test`, name: tag }).returning();
  const [key] = await db
    .insert(s.apiKeys)
    .values({ userId: user!.id, name: tag, keyHash: tag, keyPrefix: 'mp-cdel' })
    .returning();
  made.users.push(user!.id);
  return { user: user!, key: key! };
}

async function makeProvider(label = 'p') {
  const tag = uid(label);
  const [prov] = await db
    .insert(s.providers)
    .values({ name: tag, baseUrl: `http://${tag}.upstream.test` })
    .returning();
  made.providers.push(prov!.id);
  return prov!;
}

async function makeModel(
  providerId: string,
  label = 'm',
  overrides: Partial<typeof s.models.$inferInsert> = {},
) {
  const tag = uid(label);
  const [model] = await db
    .insert(s.models)
    .values({
      providerId,
      publicModelId: `${tag}/model`,
      providerModelId: `upstream-${tag}`,
      displayName: `Model ${tag}`,
      contextLength: 8192,
      inputCreditsPer1m: 1_000_000,
      outputCreditsPer1m: 2_000_000,
      ...overrides,
    })
    .returning();
  made.models.push(model!.id);
  return model!;
}

async function makePoolEntry(
  modelId: string,
  providerId: string,
  providerModelId: string,
  priority = 1,
) {
  const [entry] = await db
    .insert(s.modelProviderPool)
    .values({ modelId, providerId, providerModelId, priority, weight: 100, isEnabled: true })
    .returning();
  return entry!;
}

async function makePackage(
  modelId: string | null,
  overrides: Partial<typeof s.packages.$inferInsert> = {},
) {
  const tag = uid('pkg');
  const [pkg] = await db
    .insert(s.packages)
    .values({
      name: tag,
      kind: 'unlimited',
      creditAllowance: 10_000,
      modelId,
      durationHours: 24,
      status: 'active',
      ...overrides,
    })
    .returning();
  made.packages.push(pkg!.id);
  return pkg!;
}

async function makeRedeemCode(overrides: Partial<typeof s.redeemCodes.$inferInsert> = {}) {
  const tag = uid('code').toUpperCase().replace(/[^A-Z0-9-]/g, '');
  const [code] = await db
    .insert(s.redeemCodes)
    .values({
      code: `MP-${tag}`,
      name: tag,
      rewardType: 'package',
      active: true,
      ...overrides,
    })
    .returning();
  made.codes.push(code!.id);
  return code!;
}

async function makePayment(
  userId: string,
  overrides: Partial<typeof s.payments.$inferInsert> = {},
) {
  const tag = uid('pay');
  const [pay] = await db
    .insert(s.payments)
    .values({
      userId,
      provider: 'duitku',
      externalId: tag,
      amountCents: 10_000,
      currency: 'IDR',
      credits: 10_000,
      status: 'pending',
      ...overrides,
    })
    .returning();
  made.payments.push(pay!.id);
  return pay!;
}

after(async () => {
  if (made.codes.length) {
    await db.delete(s.giftCards).where(inArray(s.giftCards.redeemCodeId, made.codes));
    await db.delete(s.redeemCodes).where(inArray(s.redeemCodes.id, made.codes));
  }
  if (made.payments.length) {
    await db.delete(s.giftCards).where(inArray(s.giftCards.paymentId, made.payments));
    await db.delete(s.payments).where(inArray(s.payments.id, made.payments));
  }
  if (made.packages.length) {
    await db.delete(s.packages).where(inArray(s.packages.id, made.packages));
  }
  if (made.models.length) {
    await db.delete(s.modelProviderPool).where(inArray(s.modelProviderPool.modelId, made.models));
    await db.delete(s.models).where(inArray(s.models.id, made.models));
  }
  if (made.providers.length) {
    await db.delete(s.modelProviderPool).where(inArray(s.modelProviderPool.providerId, made.providers));
    await db.delete(s.providers).where(inArray(s.providers.id, made.providers));
  }
  if (made.users.length) {
    await db.delete(s.requestLogs).where(inArray(s.requestLogs.userId, made.users));
    await db.delete(s.usageRecords).where(inArray(s.usageRecords.userId, made.users));
    await db.delete(s.creditLedger).where(inArray(s.creditLedger.userId, made.users));
    await db.delete(s.payments).where(inArray(s.payments.userId, made.users));
    await db.delete(s.users).where(inArray(s.users.id, made.users));
  }
});

test('previewModelDelete reports pool entries, active packages, active non-gift codes, replacement alias warnings, and history', async () => {
  const { user, key } = await makeUser('prev');
  const p1 = await makeProvider('p1');
  const p2 = await makeProvider('p2');
  const target = await makeModel(p1.id, 'target');
  const aliasRef = await makeModel(p1.id, 'ref', { replacementModelAlias: target.publicModelId });

  await makePoolEntry(target.id, p1.id, 'up-1', 1);
  await makePoolEntry(target.id, p2.id, 'up-2', 2);

  const activePkg = await makePackage(target.id, { status: 'active' });
  await makePackage(target.id, { status: 'inactive' });

  const directCode = await makeRedeemCode({ modelId: target.id, creditAmount: 500, active: true });
  const pkgCode = await makeRedeemCode({ packageId: activePkg.id, active: true });
  await makeRedeemCode({ modelId: target.id, creditAmount: 500, active: false }); // inactive, ignored

  await db.insert(s.usageRecords).values({
    userId: user.id,
    apiKeyId: key.id,
    modelId: target.id,
    providerId: p1.id,
    requestId: uid('req'),
    promptTokens: 10,
    completionTokens: 10,
    totalTokens: 20,
    creditsConsumed: 30,
    status: 'success',
  });

  const preview = await previewModelDelete(target.id);
  assert.ok(preview);
  assert.equal(preview.poolEntryCount, 2);
  assert.equal(preview.activePackages.length, 1);
  assert.equal(preview.activePackages[0]!.id, activePkg.id);
  assert.equal(preview.activeRedeemCodes.length, 2);
  assert.deepEqual(
    preview.activeRedeemCodes.map((c) => c.id).sort(),
    [directCode.id, pkgCode.id].sort(),
  );
  assert.equal(preview.replacementReferencers.length, 1);
  assert.equal(preview.replacementReferencers[0]!.id, aliasRef.id);
  assert.equal(preview.hasHistory, true);
  assert.equal(preview.usageCount, 1);
  assert.equal(preview.canDelete, true);
});

test('blocker: active non-unlimited entitlement blocks model delete and never turns into an all-model allowance', async () => {
  const { user, key } = await makeUser('ent-block');
  const prov = await makeProvider('ent-p');
  const target = await makeModel(prov.id, 'target');
  const other = await makeModel(prov.id, 'other');

  const [ent] = await db
    .insert(s.entitlements)
    .values({
      userId: user.id,
      modelId: target.id,
      allowance: 500_000,
      remaining: 500_000,
      unlimited: false,
      source: 'admin',
      expiresAt: new Date(Date.now() + 86_400_000),
      status: 'active',
    })
    .returning();

  const res = await deleteModelSafe(target.id);
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.reason, 'blocked');
    assert.equal(res.preview?.blockers.activeEntitlements, 1);
  }

  // Model still exists and entitlement is still scoped to target (NOT null)
  const [entAfter] = await db.select().from(s.entitlements).where(eq(s.entitlements.id, ent!.id));
  assert.equal(entAfter?.modelId, target.id);

  // Confirm the user STILL cannot spend that model-specific entitlement on another model
  await assert.rejects(
    () =>
      reserve({
        userId: user.id,
        apiKeyId: key.id,
        model: {
          id: other.id,
          contextLength: other.contextLength,
          pricing: { inputCreditsPer1m: other.inputCreditsPer1m, outputCreditsPer1m: other.outputCreditsPer1m },
        },
        promptTokens: 100,
        requestedMaxTokens: 100,
        requestId: uid('res-other'),
      }),
    InsufficientCreditsError,
  );
});

test('blocker: active unlimited entitlement blocks model delete', async () => {
  const { user } = await makeUser('unlim-block');
  const prov = await makeProvider('unlim-p');
  const target = await makeModel(prov.id, 'unlim-m');

  await db.insert(s.entitlements).values({
    userId: user.id,
    modelId: target.id,
    allowance: 100_000,
    remaining: 0, // even when daily cap is exhausted, pass refills tomorrow
    unlimited: true,
    resetsAt: new Date(Date.now() + 86_400_000),
    source: 'purchase',
    expiresAt: new Date(Date.now() + 7 * 86_400_000),
    status: 'active',
  });

  const res = await deleteModelSafe(target.id);
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.reason, 'blocked');
    assert.equal(res.preview?.blockers.activeEntitlements, 1);
  }
});

test('expired entitlement does not block delete and is marked expired so it never becomes an active general allowance', async () => {
  const { user } = await makeUser('exp-ent');
  const prov = await makeProvider('exp-p');
  const target = await makeModel(prov.id, 'exp-m');

  const [ent] = await db
    .insert(s.entitlements)
    .values({
      userId: user.id,
      modelId: target.id,
      allowance: 10_000,
      remaining: 10_000,
      unlimited: false,
      source: 'admin',
      expiresAt: new Date(Date.now() - 60_000),
      status: 'active',
    })
    .returning();

  const res = await deleteModelSafe(target.id);
  assert.equal(res.ok, true);

  const [entAfter] = await db.select().from(s.entitlements).where(eq(s.entitlements.id, ent!.id));
  assert.equal(entAfter?.status, 'expired');
  assert.equal(entAfter?.modelId, null);
});

test('blocker: active reservation (status=reserved) blocks model delete', async () => {
  const { user, key } = await makeUser('rsv-block');
  const prov = await makeProvider('rsv-p');
  const target = await makeModel(prov.id, 'rsv-m');

  await db.insert(s.reservations).values({
    userId: user.id,
    apiKeyId: key.id,
    modelId: target.id,
    sourceType: 'balance',
    estimatedCredits: 100,
    status: 'reserved',
    expiresAt: new Date(Date.now() + 600_000),
  });

  const res = await deleteModelSafe(target.id);
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.reason, 'blocked');
    assert.equal(res.preview?.blockers.activeReservations, 1);
  }
});

test('blocker: open payment (pending, pending_paypal, capturing) for model package blocks delete', async () => {
  const { user } = await makeUser('pay-block');
  const prov = await makeProvider('pay-p');

  for (const status of ['pending', 'pending_paypal', 'capturing'] as const) {
    const target = await makeModel(prov.id, `pay-${status}`);
    const pkg = await makePackage(target.id, { status: 'active' });
    await makePayment(user.id, { packageId: pkg.id, status });

    const res = await deleteModelSafe(target.id, { deactivatePackages: true });
    assert.equal(res.ok, false, `status ${status} must block delete`);
    if (!res.ok) {
      assert.equal(res.reason, 'blocked');
      assert.equal(res.preview?.blockers.openPayments, 1);
    }
  }
});

test('blocker: unredeemed gift card code for model or its package blocks delete; redeemed gift card does not', async () => {
  const { user } = await makeUser('gift-block');
  const prov = await makeProvider('gift-p');
  const target = await makeModel(prov.id, 'gift-m');
  const pkg = await makePackage(target.id, { status: 'active' });
  const pay = await makePayment(user.id, { packageId: pkg.id, status: 'paid' });
  const giftCode = await makeRedeemCode({
    packageId: pkg.id,
    maxRedemptions: 1,
    redeemedCount: 0,
    active: true,
  });
  await db.insert(s.giftCards).values({
    paymentId: pay.id,
    purchaserId: user.id,
    design: 'classic',
    redeemCodeId: giftCode.id,
  });

  const blocked = await deleteModelSafe(target.id, {
    deactivatePackages: true,
    deactivateRedeemCodes: true,
  });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) {
    assert.equal(blocked.reason, 'blocked');
    assert.equal(blocked.preview?.blockers.unredeemedGiftCards, 1);
    // Gift card code must NOT appear in non-gift activeRedeemCodes
    assert.equal(blocked.preview?.activeRedeemCodes.length, 0);
  }

  // Once redeemed, it is no longer a blocker
  await db
    .update(s.redeemCodes)
    .set({ redeemedCount: 1 })
    .where(eq(s.redeemCodes.id, giftCode.id));

  const allowed = await deleteModelSafe(target.id, { deactivatePackages: true });
  assert.equal(allowed.ok, true);
});

test('gift card with refunded payment does not block delete, while disputed payment still blocks', async () => {
  const { user } = await makeUser('gift-refund');
  const prov = await makeProvider('gift-ref-p');

  // Disputed gift card -> still blocks
  const mDisputed = await makeModel(prov.id, 'gift-disputed');
  const pkgDisputed = await makePackage(mDisputed.id, { status: 'active' });
  const payDisputed = await makePayment(user.id, { packageId: pkgDisputed.id, status: 'disputed' });
  const codeDisputed = await makeRedeemCode({ packageId: pkgDisputed.id, maxRedemptions: 1, redeemedCount: 0, active: true });
  await db.insert(s.giftCards).values({
    paymentId: payDisputed.id,
    purchaserId: user.id,
    design: 'classic',
    redeemCodeId: codeDisputed.id,
  });

  const disputedPreview = await previewModelDelete(mDisputed.id);
  assert.equal(disputedPreview?.blockers.unredeemedGiftCards, 1);
  assert.equal(disputedPreview?.canDelete, false);

  // Refunded gift card -> does NOT block
  const mRefunded = await makeModel(prov.id, 'gift-refunded');
  const pkgRefunded = await makePackage(mRefunded.id, { status: 'active' });
  const payRefunded = await makePayment(user.id, { packageId: pkgRefunded.id, status: 'refunded' });
  const codeRefunded = await makeRedeemCode({ packageId: pkgRefunded.id, maxRedemptions: 1, redeemedCount: 0, active: true });
  await db.insert(s.giftCards).values({
    paymentId: payRefunded.id,
    purchaserId: user.id,
    design: 'classic',
    redeemCodeId: codeRefunded.id,
  });

  const refundedPreview = await previewModelDelete(mRefunded.id);
  assert.equal(refundedPreview?.blockers.unredeemedGiftCards, 0);
  assert.equal(refundedPreview?.activeRedeemCodes.length, 0);
  assert.equal(refundedPreview?.canDelete, true);

  const deleted = await deleteModelSafe(mRefunded.id, { deactivatePackages: true });
  assert.equal(deleted.ok, true);
});

test('blocker: recent (<24h) failed/expired payment for unlimited package blocks delete; >24h or non-unlimited does not', async () => {
  const { user } = await makeUser('pay-rescue');
  const prov = await makeProvider('pay-rescue-p');

  for (const status of ['failed', 'expired'] as const) {
    const mRecent = await makeModel(prov.id, `rescue-${status}`);
    const pkgUnlimited = await makePackage(mRecent.id, { kind: 'unlimited', status: 'active' });
    await makePayment(user.id, {
      packageId: pkgUnlimited.id,
      status,
      createdAt: new Date(Date.now() - 2 * 3_600_000), // 2h ago
    });

    const blocked = await deleteModelSafe(mRecent.id, { deactivatePackages: true });
    assert.equal(blocked.ok, false, `recent ${status} unlimited payment must block delete`);
    if (!blocked.ok) {
      assert.equal(blocked.reason, 'blocked');
      assert.equal(blocked.preview?.blockers.openPayments, 1);
    }
  }

  // Older than 24h -> does NOT block
  const mOld = await makeModel(prov.id, 'rescue-old');
  const pkgOld = await makePackage(mOld.id, { kind: 'unlimited', status: 'active' });
  await makePayment(user.id, {
    packageId: pkgOld.id,
    status: 'expired',
    createdAt: new Date(Date.now() - 25 * 3_600_000), // 25h ago
  });
  const okOld = await deleteModelSafe(mOld.id, { deactivatePackages: true });
  assert.equal(okOld.ok, true);

  // Recent failed payment on non-unlimited package -> does NOT block
  const mTokens = await makeModel(prov.id, 'rescue-tokens');
  const pkgTokens = await makePackage(mTokens.id, { kind: 'tokens', status: 'active' });
  await makePayment(user.id, {
    packageId: pkgTokens.id,
    status: 'failed',
    createdAt: new Date(Date.now() - 1 * 3_600_000),
  });
  const okTokens = await deleteModelSafe(mTokens.id, { deactivatePackages: true });
  assert.equal(okTokens.ok, true);
});

test('consent required: active packages and active non-gift redeem codes reject delete until explicitly approved', async () => {
  const prov = await makeProvider('consent-p');
  const target = await makeModel(prov.id, 'consent-m');
  const pkg = await makePackage(target.id, { status: 'active' });
  const code = await makeRedeemCode({ packageId: pkg.id, active: true });

  // Neither approved
  const r1 = await deleteModelSafe(target.id, {});
  assert.equal(r1.ok, false);
  if (!r1.ok) {
    assert.equal(r1.reason, 'consent_required');
    assert.deepEqual(r1.missingConsents?.sort(), ['deactivatePackages', 'deactivateRedeemCodes']);
  }

  // Only packages approved
  const r2 = await deleteModelSafe(target.id, { deactivatePackages: true });
  assert.equal(r2.ok, false);
  if (!r2.ok) {
    assert.equal(r2.reason, 'consent_required');
    assert.deepEqual(r2.missingConsents, ['deactivateRedeemCodes']);
  }

  // Model, package, and code must remain untouched after rejected attempts
  const [mCheck] = await db.select().from(s.models).where(eq(s.models.id, target.id));
  const [pCheck] = await db.select().from(s.packages).where(eq(s.packages.id, pkg.id));
  const [cCheck] = await db.select().from(s.redeemCodes).where(eq(s.redeemCodes.id, code.id));
  assert.ok(mCheck);
  assert.equal(pCheck?.status, 'active');
  assert.equal(cCheck?.active, true);
});

test('successful model delete removes pool entries, deactivates packages/codes, and preserves billing & usage history', async () => {
  const { user, key } = await makeUser('hist');
  const p1 = await makeProvider('hist-p1');
  const p2 = await makeProvider('hist-p2');
  const target = await makeModel(p1.id, 'hist-m');
  await makePoolEntry(target.id, p1.id, 'up-1', 1);
  await makePoolEntry(target.id, p2.id, 'up-2', 2);

  const pkg = await makePackage(target.id, { status: 'active' });
  const code = await makeRedeemCode({ modelId: target.id, creditAmount: 1000, active: true });

  // Create real settled billing history
  await grantCredits({ userId: user.id, amount: 50_000, entryType: 'purchase', reference: uid('ref') });
  const reqId = uid('hist-req');
  const pricing = { inputCreditsPer1m: target.inputCreditsPer1m, outputCreditsPer1m: target.outputCreditsPer1m };
  const rsv = await reserve({
    userId: user.id,
    apiKeyId: key.id,
    model: { id: target.id, contextLength: target.contextLength, pricing },
    promptTokens: 100,
    requestedMaxTokens: 100,
    requestId: reqId,
  });
  await settle({
    reservation: rsv,
    userId: user.id,
    promptTokens: 100,
    completionTokens: 50,
    pricing,
    requestId: reqId,
    status: 'success',
  });
  await db.insert(s.requestLogs).values({
    requestId: reqId,
    userId: user.id,
    apiKeyId: key.id,
    modelAlias: target.publicModelId,
    resolvedModelId: target.id,
    providerName: p1.name,
    status: 'success',
  });

  const res = await deleteModelSafe(target.id, {
    deactivatePackages: true,
    deactivateRedeemCodes: true,
  });
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.deletedPoolEntryCount, 2);
    assert.deepEqual(res.deactivatedPackageIds, [pkg.id]);
    assert.deepEqual(res.deactivatedRedeemCodeIds, [code.id]);
  }

  // Model and its pool entries are gone
  const [mAfter] = await db.select().from(s.models).where(eq(s.models.id, target.id));
  assert.equal(mAfter, undefined);
  const poolAfter = await db
    .select()
    .from(s.modelProviderPool)
    .where(eq(s.modelProviderPool.modelId, target.id));
  assert.equal(poolAfter.length, 0);

  // Package & code deactivated
  const [pkgAfter] = await db.select().from(s.packages).where(eq(s.packages.id, pkg.id));
  assert.equal(pkgAfter?.status, 'inactive');
  const [codeAfter] = await db.select().from(s.redeemCodes).where(eq(s.redeemCodes.id, code.id));
  assert.equal(codeAfter?.active, false);

  // History rows are preserved (unlinked with modelId=null)
  const [usageAfter] = await db.select().from(s.usageRecords).where(eq(s.usageRecords.requestId, reqId));
  assert.ok(usageAfter);
  assert.equal(usageAfter.modelId, null);
  const [logAfter] = await db.select().from(s.requestLogs).where(eq(s.requestLogs.requestId, reqId));
  assert.ok(logAfter);
  assert.equal(logAfter.resolvedModelId, null);
  const [rsvAfter] = await db.select().from(s.reservations).where(eq(s.reservations.id, rsv.id));
  assert.ok(rsvAfter);
  assert.equal(rsvAfter.modelId, null);
  const ledgerAfter = await db.select().from(s.creditLedger).where(eq(s.creditLedger.userId, user.id));
  assert.ok(ledgerAfter.length >= 2);
});

test('deleteProviderSafe refuses implicit cascade, validates reassign target, and atomically handles reassign vs delete', async () => {
  const { user } = await makeUser('prov-del');
  const pOld = await makeProvider('old');
  const pNew = await makeProvider('new');

  // mReassign has pool entries on both pOld and pNew
  const mReassign = await makeModel(pOld.id, 'reassign');
  await makePoolEntry(mReassign.id, pOld.id, 'old-upstream-id', 1);
  await makePoolEntry(mReassign.id, pNew.id, 'new-upstream-id', 2);

  // mDelete has no alternative pool entries (only pOld)
  const mDelete = await makeModel(pOld.id, 'delete');
  await makePoolEntry(mDelete.id, pOld.id, 'only-old-id', 1);

  // mFallback belongs to pNew, uses pOld as fallback_provider_id and also has a pool entry on pOld
  const mFallback = await makeModel(pNew.id, 'fallback', { fallbackProviderId: pOld.id });
  await makePoolEntry(mFallback.id, pOld.id, 'fb-old-id', 2);

  const preview = await previewProviderDelete(pOld.id);
  assert.ok(preview);
  assert.equal(preview.poolEntryCount, 3);
  assert.equal(preview.fallbackModelCount, 1);
  assert.equal(preview.primaryModels.length, 2);

  const pmReassign = preview.primaryModels.find((pm) => pm.model.id === mReassign.id)!;
  const pmDelete = preview.primaryModels.find((pm) => pm.model.id === mDelete.id)!;
  assert.equal(pmReassign.alternatives.length, 1);
  assert.equal(pmReassign.alternatives[0]!.providerId, pNew.id);
  assert.equal(pmDelete.alternatives.length, 0);

  // 1. Missing choice for primary models -> refused (never CASCADE)
  const missing = await deleteProviderSafe(pOld.id, {});
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.reason, 'missing_model_action');

  // 2. Invalid reassign target (not in pool) -> refused
  const badTarget = await deleteProviderSafe(pOld.id, {
    modelActions: {
      [mReassign.id]: { action: 'reassign', targetProviderId: pNew.id },
      [mDelete.id]: { action: 'reassign', targetProviderId: pNew.id },
    },
  });
  assert.equal(badTarget.ok, false);
  if (!badTarget.ok) {
    assert.equal(badTarget.reason, 'invalid_reassign_target');
    assert.equal(badTarget.modelId, mDelete.id);
  }
  // mReassign must NOT have been mutated because transaction rolled back
  const [mReassignStillOld] = await db.select().from(s.models).where(eq(s.models.id, mReassign.id));
  assert.equal(mReassignStillOld?.providerId, pOld.id);

  // 3. Blocker on mDelete rolls back the ENTIRE provider delete (including mReassign)
  const [blockerEnt] = await db
    .insert(s.entitlements)
    .values({
      userId: user.id,
      modelId: mDelete.id,
      allowance: 1000,
      remaining: 1000,
      unlimited: false,
      source: 'admin',
      expiresAt: new Date(Date.now() + 86_400_000),
      status: 'active',
    })
    .returning();

  const blocked = await deleteProviderSafe(pOld.id, {
    modelActions: {
      [mReassign.id]: { action: 'reassign', targetProviderId: pNew.id },
      [mDelete.id]: { action: 'delete' },
    },
  });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) {
    assert.equal(blocked.reason, 'blocked');
    assert.equal(blocked.modelId, mDelete.id);
    assert.equal(
      blocked.preview?.primaryModels.length,
      2,
      'failure preview must be built after rollback and still include all 2 primary models',
    );
  }
  const [mReassignRolledBack] = await db.select().from(s.models).where(eq(s.models.id, mReassign.id));
  assert.equal(mReassignRolledBack?.providerId, pOld.id);

  // Remove the blocker entitlement and retry
  await db.delete(s.entitlements).where(eq(s.entitlements.id, blockerEnt!.id));

  // 4. Reassign mReassign + delete mDelete -> succeeds
  const ok = await deleteProviderSafe(pOld.id, {
    modelActions: {
      [mReassign.id]: { action: 'reassign', targetProviderId: pNew.id },
      [mDelete.id]: { action: 'delete' },
    },
  });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.reassignedModels.length, 1);
    assert.equal(ok.reassignedModels[0]!.targetProviderId, pNew.id);
    assert.equal(ok.reassignedModels[0]!.targetProviderModelId, 'new-upstream-id');
    assert.equal(ok.deletedModels.length, 1);
    assert.equal(ok.deletedModels[0]!.modelId, mDelete.id);
  }

  // Verify final DB state
  const [pOldAfter] = await db.select().from(s.providers).where(eq(s.providers.id, pOld.id));
  assert.equal(pOldAfter, undefined);

  const [mReassignAfter] = await db.select().from(s.models).where(eq(s.models.id, mReassign.id));
  assert.equal(mReassignAfter?.providerId, pNew.id);
  assert.equal(mReassignAfter?.providerModelId, 'new-upstream-id');

  const [mDeleteAfter] = await db.select().from(s.models).where(eq(s.models.id, mDelete.id));
  assert.equal(mDeleteAfter, undefined);

  // fallback_provider_id set to null by ON DELETE SET NULL
  const [mFallbackAfter] = await db.select().from(s.models).where(eq(s.models.id, mFallback.id));
  assert.equal(mFallbackAfter?.fallbackProviderId, null);

  // Pool entries for pOld are all gone; mReassign's pool entry for pNew remains
  const oldPool = await db
    .select()
    .from(s.modelProviderPool)
    .where(eq(s.modelProviderPool.providerId, pOld.id));
  assert.equal(oldPool.length, 0);
  const newPool = await db
    .select()
    .from(s.modelProviderPool)
    .where(eq(s.modelProviderPool.modelId, mReassign.id));
  assert.equal(newPool.length, 1);
  assert.equal(newPool[0]!.providerId, pNew.id);
});
