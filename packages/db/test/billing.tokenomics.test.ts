// Real-DB check of the three funding paths. Run against the test DB only:
//   set -a; . ../../.env.test; set +a; npx tsx --test src/billing.tokenomics.test.ts
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../src/index.ts';
import * as s from '../src/schema.ts';
import {
  grantCredits,
  grantPackage,
  hasSufficientFundingSource,
  isHeldReserveFailure,
  InsufficientCreditsError,
  reserve,
  settle,
} from '../src/billing.ts';
import { withTransaction } from '../src/index.ts';

if (process.env.ALLOW_TEST_DB_WRITE !== '1' || !/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL ?? '')) {
  throw new Error('refusing to run: needs ALLOW_TEST_DB_WRITE=1 and a local DATABASE_URL');
}

const run = `tok-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const made = { users: [] as string[], providers: [] as string[], packages: [] as string[] };

async function setup() {
  const tag = `${run}-${Math.random().toString(36).slice(2, 8)}`;
  const [user] = await db.insert(s.users).values({ email: `${tag}@tok.test`, name: tag }).returning();
  const [key] = await db.insert(s.apiKeys).values({ userId: user!.id, name: tag, keyHash: tag, keyPrefix: 'mp-tok' }).returning();
  const [prov] = await db.insert(s.providers).values({ name: tag, baseUrl: 'http://tok.upstream.test' }).returning();
  // 2x in / 4x out
  const [model] = await db
    .insert(s.models)
    .values({ providerId: prov!.id, publicModelId: `${tag}/m`, providerModelId: 'm', displayName: 'M', contextLength: 1000, inputCreditsPer1m: 2_000_000, outputCreditsPer1m: 4_000_000 })
    .returning();
  made.users.push(user!.id);
  made.providers.push(prov!.id);
  return { user: user!, key: key!, model: model! };
}

const pkg = async (kind: 'balance' | 'tokens' | 'unlimited', modelId: string | null = null) => {
  const [p] = await db.insert(s.packages).values({ name: `${run}-${kind}-${Math.random().toString(36).slice(2, 8)}`, kind, creditAllowance: 1, modelId }).returning();
  made.packages.push(p!.id);
  return p!;
};

test('reserve retry checks each funding source independently in its own units', () => {
  assert.equal(
    hasSufficientFundingSource({
      walletCredits: 98,
      packCredits: [],
      passRemainingRaw: null,
      requiredCredits: 42,
      requiredRaw: 42,
    }),
    true,
  );
  assert.equal(
    hasSufficientFundingSource({
      walletCredits: 0,
      packCredits: [98],
      passRemainingRaw: null,
      requiredCredits: 42,
      requiredRaw: 42,
    }),
    true,
  );
  assert.equal(
    hasSufficientFundingSource({
      walletCredits: 0,
      packCredits: [],
      passRemainingRaw: 42,
      requiredCredits: 42,
      requiredRaw: 42,
    }),
    true,
  );
  assert.equal(
    hasSufficientFundingSource({
      walletCredits: 41,
      packCredits: [40, 40],
      passRemainingRaw: 41,
      requiredCredits: 42,
      requiredRaw: 42,
    }),
    false,
  );
});

test('reserve retry that still cannot acquire an apparently sufficient source is classified as held', () => {
  assert.equal(
    isHeldReserveFailure({
      walletHeldEnough: false,
      packHeld: false,
      passHeld: false,
      retryFailed: true,
      fundingSourceSufficient: true,
    }),
    true,
  );
  assert.equal(
    isHeldReserveFailure({
      walletHeldEnough: false,
      packHeld: false,
      passHeld: false,
      retryFailed: false,
      fundingSourceSufficient: true,
    }),
    false,
  );
});

test('token pack, then balance, then unlimited pass', async () => {
  const { user, key, model } = await setup();
  const pricing = { inputCreditsPer1m: model.inputCreditsPer1m, outputCreditsPer1m: model.outputCreditsPer1m };
  const call = async (id: string, prompt: number, completion: number) => {
    const r = await reserve({ userId: user.id, apiKeyId: key.id, model: { id: model.id, contextLength: 1000, pricing }, promptTokens: prompt, requestedMaxTokens: completion, requestId: id });
    const st = await settle({ reservation: r, userId: user.id, promptTokens: prompt, completionTokens: completion, pricing, requestId: id, status: 'success' });
    return { r, st };
  };

  // Token pack: 100 in + 100 out = 200 + 400 = 600 credits.
  const tokensPkg = await pkg('tokens');
  await withTransaction((tx) => grantPackage(tx, { userId: user.id, pkg: tokensPkg, amount: 1_000, source: 'purchase', reference: run }));
  const a = await call(`${run}-a`, 100, 100);
  assert.equal(a.r.sourceType, 'entitlement');
  assert.equal(a.st.actualCredits, 600);
  const [pack] = await db.select().from(s.entitlements).where(eq(s.entitlements.userId, user.id));
  assert.equal(pack!.remaining, 400);
  assert.ok(pack!.expiresAt.getTime() - Date.now() > 29 * 86_400_000, 'token pack lasts 30 days');

  // Pack can't cover the next 600 → balance pays.
  const balancePkg = await pkg('balance');
  await withTransaction((tx) => grantPackage(tx, { userId: user.id, pkg: balancePkg, amount: 5_000, source: 'purchase', reference: run }));
  const b = await call(`${run}-b`, 100, 100);
  assert.equal(b.r.sourceType, 'balance');
  const [bal] = await db.select().from(s.balances).where(eq(s.balances.userId, user.id));
  assert.equal(bal!.credits, 4_400);

  // Unlimited pass: input-equivalent tokens (output weighted 4x/2x = 2), no credit revenue recorded.
  const passPkg = await pkg('unlimited', model.id);
  await withTransaction((tx) => grantPackage(tx, { userId: user.id, pkg: passPkg, amount: 400, source: 'purchase', reference: run }));
  const c = await call(`${run}-c`, 100, 100);
  const [pass] = await db
    .select()
    .from(s.entitlements)
    .where(and(eq(s.entitlements.userId, user.id), eq(s.entitlements.unlimited, true)));
  assert.equal(c.r.sourceId, pass!.id);
  assert.equal(c.st.actualCredits, 0);
  assert.equal(pass!.remaining, 100, '400 daily - (100 in + 100 out x2)');

  // Over today's fair use → billed from balance instead of blocked.
  const d = await call(`${run}-d`, 100, 100);
  assert.equal(d.r.sourceType, 'balance');

  // Next day the cap refills.
  await db.update(s.entitlements).set({ resetsAt: new Date(Date.now() - 1000) }).where(eq(s.entitlements.id, pass!.id));
  const e = await call(`${run}-e`, 100, 100);
  assert.equal(e.r.sourceId, pass!.id);
  const [refilled] = await db.select().from(s.entitlements).where(eq(s.entitlements.id, pass!.id));
  assert.equal(refilled!.remaining, 100);
  assert.ok(refilled!.resetsAt!.getTime() > Date.now());
});

test('reserve reports insufficient credits and whether reducing output can help', async () => {
  const { user, key, model } = await setup();
  const pricing = { inputCreditsPer1m: model.inputCreditsPer1m, outputCreditsPer1m: model.outputCreditsPer1m };
  const input = {
    userId: user.id,
    apiKeyId: key.id,
    model: { id: model.id, contextLength: 1000, pricing },
    promptTokens: 2,
    requestedMaxTokens: 3,
    requestId: `${run}-empty`,
  };

  await assert.rejects(reserve(input), (error: unknown) => {
    assert.ok(error instanceof InsufficientCreditsError);
    assert.equal(error.reason, 'insufficient');
    assert.equal(error.required, 16);
    assert.equal(error.available, 0);
    assert.equal(error.canLowerOutputLimit, false);
    return true;
  });

  await grantCredits({ userId: user.id, amount: 8, entryType: 'admin_adjustment', reference: `${run}-low` });
  await assert.rejects(reserve({ ...input, requestId: `${run}-low` }), (error: unknown) => {
    assert.ok(error instanceof InsufficientCreditsError);
    assert.equal(error.available, 8);
    assert.equal(error.canLowerOutputLimit, true);
    return true;
  });
});

test('reserve clamps negative wallet balances to zero with and without a hold', async () => {
  const withoutHold = await setup();
  const pricing = {
    inputCreditsPer1m: withoutHold.model.inputCreditsPer1m,
    outputCreditsPer1m: withoutHold.model.outputCreditsPer1m,
  };
  await grantCredits({
    userId: withoutHold.user.id,
    amount: 1,
    entryType: 'admin_adjustment',
    reference: `${run}-negative-wallet`,
  });
  await db.update(s.balances).set({ credits: -10 }).where(eq(s.balances.userId, withoutHold.user.id));
  await assert.rejects(
    reserve({
      userId: withoutHold.user.id,
      apiKeyId: withoutHold.key.id,
      model: { id: withoutHold.model.id, contextLength: 1000, pricing },
      promptTokens: 2,
      requestedMaxTokens: 3,
      requestId: `${run}-negative-wallet-empty`,
    }),
    (error: unknown) => {
      assert.ok(error instanceof InsufficientCreditsError);
      assert.equal(error.reason, 'insufficient');
      assert.equal(error.available, 0);
      return true;
    },
  );

  const withHold = await setup();
  const heldPricing = {
    inputCreditsPer1m: withHold.model.inputCreditsPer1m,
    outputCreditsPer1m: withHold.model.outputCreditsPer1m,
  };
  await grantCredits({
    userId: withHold.user.id,
    amount: 110,
    entryType: 'admin_adjustment',
    reference: `${run}-negative-wallet-held`,
  });
  await reserve({
    userId: withHold.user.id,
    apiKeyId: withHold.key.id,
    model: { id: withHold.model.id, contextLength: 1000, pricing: heldPricing },
    promptTokens: 1,
    requestedMaxTokens: 25,
    requestId: `${run}-negative-wallet-hold`,
  });
  await db.update(s.balances).set({ credits: -10 }).where(eq(s.balances.userId, withHold.user.id));
  await assert.rejects(
    reserve({
      userId: withHold.user.id,
      apiKeyId: withHold.key.id,
      model: { id: withHold.model.id, contextLength: 1000, pricing: heldPricing },
      promptTokens: 1,
      requestedMaxTokens: 10,
      requestId: `${run}-negative-wallet-refused`,
    }),
    (error: unknown) => {
      assert.ok(error instanceof InsufficientCreditsError);
      assert.equal(error.reason, 'held');
      assert.equal(error.available, 0);
      return true;
    },
  );
});

test('reserve reports a held wallet budget without counting expired reservation rows as free', async () => {
  const { user, key, model } = await setup();
  const pricing = { inputCreditsPer1m: model.inputCreditsPer1m, outputCreditsPer1m: model.outputCreditsPer1m };
  await grantCredits({ userId: user.id, amount: 100, entryType: 'admin_adjustment', reference: `${run}-wallet` });
  const held = await reserve({
    userId: user.id,
    apiKeyId: key.id,
    model: { id: model.id, contextLength: 1000, pricing },
    promptTokens: 1,
    requestedMaxTokens: 20,
    requestId: `${run}-wallet-hold`,
  });
  await db.update(s.reservations).set({ expiresAt: new Date(Date.now() - 60_000) }).where(eq(s.reservations.id, held.id));

  await assert.rejects(
    reserve({
      userId: user.id,
      apiKeyId: key.id,
      model: { id: model.id, contextLength: 1000, pricing },
      promptTokens: 1,
      requestedMaxTokens: 10,
      requestId: `${run}-wallet-refused`,
    }),
    (error: unknown) => {
      assert.ok(error instanceof InsufficientCreditsError);
      assert.equal(error.reason, 'held');
      assert.equal(error.required, 42);
      assert.equal(error.available, 18);
      assert.equal(error.canLowerOutputLimit, true);
      return true;
    },
  );
});

test('reserve reports held budget per pack and does not combine distinct packs', async () => {
  const { user, key, model } = await setup();
  const pricing = { inputCreditsPer1m: model.inputCreditsPer1m, outputCreditsPer1m: model.outputCreditsPer1m };
  const tokenPack = await pkg('tokens');
  await withTransaction((tx) => grantPackage(tx, { userId: user.id, pkg: tokenPack, amount: 100, source: 'purchase', reference: `${run}-pack` }));
  const held = await reserve({
    userId: user.id,
    apiKeyId: key.id,
    model: { id: model.id, contextLength: 1000, pricing },
    promptTokens: 1,
    requestedMaxTokens: 20,
    requestId: `${run}-pack-hold`,
  });
  assert.equal(held.sourceType, 'entitlement');

  await assert.rejects(
    reserve({
      userId: user.id,
      apiKeyId: key.id,
      model: { id: model.id, contextLength: 1000, pricing },
      promptTokens: 1,
      requestedMaxTokens: 10,
      requestId: `${run}-pack-refused`,
    }),
    (error: unknown) => {
      assert.ok(error instanceof InsufficientCreditsError);
      assert.equal(error.reason, 'held');
      assert.equal(error.available, 18);
      return true;
    },
  );

  const otherPack = await pkg('tokens');
  await withTransaction((tx) => grantPackage(tx, { userId: user.id, pkg: otherPack, amount: 30, source: 'purchase', reference: `${run}-pack-other` }));
  const secondHeld = await reserve({
    userId: user.id,
    apiKeyId: key.id,
    model: { id: model.id, contextLength: 1000, pricing },
    promptTokens: 1,
    requestedMaxTokens: 7,
    requestId: `${run}-pack-second-hold`,
  });
  assert.notEqual(secondHeld.sourceId, held.sourceId);

  const smallPackUser = await setup();
  const firstSmallPack = await pkg('tokens');
  const secondSmallPack = await pkg('tokens');
  for (const [pack, suffix] of [[firstSmallPack, 'a'], [secondSmallPack, 'b']] as const) {
    await withTransaction((tx) => grantPackage(tx, { userId: smallPackUser.user.id, pkg: pack, amount: 30, source: 'purchase', reference: `${run}-split-${suffix}` }));
    await reserve({
      userId: smallPackUser.user.id,
      apiKeyId: smallPackUser.key.id,
      model: { id: smallPackUser.model.id, contextLength: 1000, pricing },
      promptTokens: 1,
      requestedMaxTokens: 7,
      requestId: `${run}-split-hold-${suffix}`,
    });
  }
  await assert.rejects(
    reserve({
      userId: smallPackUser.user.id,
      apiKeyId: smallPackUser.key.id,
      model: { id: smallPackUser.model.id, contextLength: 1000, pricing },
      promptTokens: 2,
      requestedMaxTokens: 7,
      requestId: `${run}-split-refused`,
    }),
    (error: unknown) => {
      assert.ok(error instanceof InsufficientCreditsError);
      assert.equal(error.reason, 'insufficient');
      return true;
    },
  );
});

test('reserve reports an unlimited-pass-only hold without mixing its token units into available credits', async () => {
  const { user, key, model } = await setup();
  const pricing = { inputCreditsPer1m: model.inputCreditsPer1m, outputCreditsPer1m: model.outputCreditsPer1m };
  const pass = await pkg('unlimited', model.id);
  await withTransaction((tx) => grantPackage(tx, { userId: user.id, pkg: pass, amount: 50, source: 'purchase', reference: `${run}-pass` }));
  await reserve({
    userId: user.id,
    apiKeyId: key.id,
    model: { id: model.id, contextLength: 1000, pricing },
    promptTokens: 1,
    requestedMaxTokens: 20,
    requestId: `${run}-pass-hold`,
  });

  await assert.rejects(
    reserve({
      userId: user.id,
      apiKeyId: key.id,
      model: { id: model.id, contextLength: 1000, pricing },
      promptTokens: 1,
      requestedMaxTokens: 10,
      requestId: `${run}-pass-refused`,
    }),
    (error: unknown) => {
      assert.ok(error instanceof InsufficientCreditsError);
      assert.equal(error.reason, 'held');
      assert.equal(error.available, 0);
      assert.equal(error.onlyUnlimitedPassHeld, true);
      return true;
    },
  );
});

after(async () => {
  await db.delete(s.creditLedger).where(inArray(s.creditLedger.userId, made.users));
  await db.delete(s.usageRecords).where(inArray(s.usageRecords.userId, made.users));
  await db.delete(s.users).where(inArray(s.users.id, made.users));
  await db.delete(s.packages).where(inArray(s.packages.id, made.packages));
  await db.delete(s.providers).where(inArray(s.providers.id, made.providers));
  process.exit(0);
});
