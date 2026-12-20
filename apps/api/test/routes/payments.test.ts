import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { app } from '../../src/app';
import { freezeRateWindow } from '../../src/test-helpers/rate-window';
import { db, withTransaction, schema as s } from '@morphic/db';
import { markPaymentIfOpen, getBalance } from '@morphic/db/billing';
import {
  verifyCallbackSignature,
  createTransaction,
  checkTransactionStatus,
  assertDuitkuConfig,
  DUITKU_PRIMARY_PAYMENT_METHOD,
  DUITKU_BACKUP_PAYMENT_METHOD,
} from '../../src/lib/payments/duitku';
import { ALLOWED_DUITKU_PAYMENT_METHODS } from '../../src/handlers/payments';
import { invalidateAppSettingsCacheForTests } from '../../src/lib/app-settings';
import { eq, sql } from 'drizzle-orm';
import { IDR_PER_USD } from '@morphic/shared/credits';

function md5(data: string): string {
  return createHash('md5').update(data).digest('hex');
}

/** Temporarily set app_settings.idr_per_usd, invalidate the API cache, and restore the row after. */
async function withIdrPerUsd<T>(value: number, run: () => Promise<T>): Promise<T> {
  const [previous] = await db
    .select({ value: s.appSettings.value })
    .from(s.appSettings)
    .where(eq(s.appSettings.key, 'idr_per_usd'))
    .limit(1);
  await db
    .insert(s.appSettings)
    .values({ key: 'idr_per_usd', value })
    .onConflictDoUpdate({
      target: s.appSettings.key,
      set: { value, updatedAt: new Date() },
    });
  invalidateAppSettingsCacheForTests();
  try {
    return await run();
  } finally {
    if (previous) {
      await db
        .update(s.appSettings)
        .set({ value: previous.value, updatedAt: new Date() })
        .where(eq(s.appSettings.key, 'idr_per_usd'));
    } else {
      await db.delete(s.appSettings).where(eq(s.appSettings.key, 'idr_per_usd'));
    }
    invalidateAppSettingsCacheForTests();
  }
}

test('Security Test 1: Duitku /create bills a USD package in IDR at the fixed rate', { timeout: 15000 }, async () => {
  const runId = Date.now();

  const [user] = await db
    .insert(s.users)
    .values({ name: 'Tester USD', email: `tester-usd-${runId}@test.dev` })
    .returning();

  const token = `test_usd_session_${runId}`;
  await db.insert(s.sessions).values({
    userId: user.id,
    token,
    expiresAt: new Date(Date.now() + 3600_000),
  });

  const [pkgUsd] = await db
    .insert(s.packages)
    .values({
      name: `USD Package ${runId}`,
      priceCents: 500,
      currency: 'USD',
      creditAllowance: 10000,
      status: 'active',
    })
    .returning();

  // Duitku itself is mocked: this test is about what we bill, and .env.test only carries
  // placeholder credentials, which the real sandbox rejects with "Wrong signature".
  const sent: { paymentAmount?: number }[] = [];
  const f = mock.method(globalThis, 'fetch', async (_url: any, init: any) => {
    sent.push(JSON.parse(String(init?.body ?? '{}')));
    return new Response(
      JSON.stringify({ paymentUrl: 'https://sandbox.duitku.com/pay/mock', reference: 'MOCKREF', statusCode: '00', statusMessage: 'SUCCESS' }),
      { status: 200 },
    );
  });
  let res: Response;
  invalidateAppSettingsCacheForTests();
  try {
    res = await app.request('/v1/payments/create', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ packageId: pkgUsd.id }),
    });
  } finally {
    f.mock.restore();
  }

  // Since 7ef47dc any package can be paid through Duitku; USD prices are converted at the
  // current app_settings.idr_per_usd rate. The invoice must be in IDR for exactly that amount.
  const [rateRow] = await db
    .select({ value: s.appSettings.value })
    .from(s.appSettings)
    .where(eq(s.appSettings.key, 'idr_per_usd'))
    .limit(1);
  const idrPerUsd =
    typeof rateRow?.value === 'number' ? rateRow.value : Number(rateRow?.value ?? IDR_PER_USD);
  const expectedIdr = Math.round(5 * idrPerUsd);
  assert.equal(res.status, 200);
  assert.equal(sent[0]?.paymentAmount, expectedIdr);
  const [payment] = await db
    .select({ currency: s.payments.currency, amountCents: s.payments.amountCents })
    .from(s.payments)
    .where(eq(s.payments.userId, user.id))
    .limit(1);
  assert.equal(payment?.currency, 'IDR');
  assert.equal(payment?.amountCents, expectedIdr);
});

test('Duitku /create converts a USD package at the 18,899 app_settings rate', { timeout: 15000 }, async () => {
  const runId = Date.now();
  await withIdrPerUsd(18_899, async () => {
    const [user] = await db
      .insert(s.users)
      .values({ name: 'Tester USD 18899', email: `tester-usd-18899-${runId}@test.dev` })
      .returning();
    const token = `test_usd_18899_session_${runId}`;
    await db.insert(s.sessions).values({
      userId: user.id,
      token,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const [pkgUsd] = await db
      .insert(s.packages)
      .values({
        name: `USD 18899 Package ${runId}`,
        priceCents: 500,
        currency: 'USD',
        creditAllowance: 10000,
        status: 'active',
      })
      .returning();

    const sent: { paymentAmount?: number }[] = [];
    const f = mock.method(globalThis, 'fetch', async (_url: RequestInfo | URL, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body ?? '{}')));
      return new Response(
        JSON.stringify({ paymentUrl: 'https://sandbox.duitku.com/pay/mock', reference: 'MOCKREF', statusCode: '00', statusMessage: 'SUCCESS' }),
        { status: 200 },
      );
    });
    let res: Response;
    try {
      res = await app.request('/v1/payments/create', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ packageId: pkgUsd.id }),
      });
    } finally {
      f.mock.restore();
    }

    const expectedIdr = Math.round(5 * 18_899);
    assert.equal(res.status, 200);
    assert.equal(sent[0]?.paymentAmount, expectedIdr);
    const [payment] = await db
      .select({ currency: s.payments.currency, amountCents: s.payments.amountCents })
      .from(s.payments)
      .where(eq(s.payments.userId, user.id))
      .limit(1);
    assert.equal(payment?.currency, 'IDR');
    assert.equal(payment?.amountCents, expectedIdr);
  });
});

test('PayPal /paypal/create-order converts an IDR package at the 18,899 app_settings rate', { timeout: 30000 }, async () => {
  const runId = Date.now();
  const savedEnv = {
    clientId: process.env.PAYPAL_CLIENT_ID,
    clientSecret: process.env.PAYPAL_CLIENT_SECRET,
  };
  await withIdrPerUsd(18_899, async () => {
    process.env.PAYPAL_CLIENT_ID = 'phase1a-client';
    process.env.PAYPAL_CLIENT_SECRET = 'phase1a-secret';
    const [user] = await db
      .insert(s.users)
      .values({ name: 'Tester IDR 18899', email: `tester-idr-18899-${runId}@test.dev` })
      .returning();
    const token = `test_idr_18899_session_${runId}`;
    await db.insert(s.sessions).values({
      userId: user.id,
      token,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const [pkgIdr] = await db
      .insert(s.packages)
      .values({
        name: `IDR 18899 Package ${runId}`,
        priceCents: 181_000,
        currency: 'IDR',
        creditAllowance: 10000,
        status: 'active',
      })
      .returning();

    const orderRequests: Array<{ purchase_units?: Array<{ amount?: { currency_code?: string; value?: string } }> }> = [];
    const originalFetch = globalThis.fetch;
    const f = mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof url === 'string' ? url : url.toString();
      if (u.includes('/v1/oauth2/token')) {
        return new Response(JSON.stringify({ access_token: 'test-token', expires_in: 3600 }), { status: 200 });
      }
      if (u.includes('/v2/checkout/orders')) {
        orderRequests.push(JSON.parse(String(init?.body ?? '{}')));
        return new Response(
          JSON.stringify({
            id: `ORDER-${runId}`,
            links: [{ href: 'https://sandbox.paypal.com/checkoutnow?token=mock', rel: 'approve' }],
          }),
          { status: 200 },
        );
      }
      return originalFetch(url, init);
    });
    let res: Response;
    try {
      res = await app.request('/v1/payments/paypal/create-order', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ packageId: pkgIdr.id }),
      });
    } finally {
      f.mock.restore();
    }

    const baseUsdCents = Math.round((181_000 / 18_899) * 100);
    assert.equal(baseUsdCents, 958);
    // PayPal fee pass-through (+5% + $0.35), rounded up: ceil((958 + 35) * 100 / 95) = 1046.
    const expectedUsdCents = Math.ceil(((baseUsdCents + 35) * 100) / 95);
    assert.equal(expectedUsdCents, 1046);
    assert.equal(res.status, 200);
    const amount = orderRequests[0]?.purchase_units?.[0]?.amount;
    assert.equal(amount?.currency_code, 'USD');
    assert.equal(amount?.value, '10.46');
    const [payment] = await db
      .select({ currency: s.payments.currency, amountCents: s.payments.amountCents })
      .from(s.payments)
      .where(eq(s.payments.userId, user.id))
      .limit(1);
    assert.equal(payment?.currency, 'USD');
    assert.equal(payment?.amountCents, expectedUsdCents);
  }).finally(() => {
    if (savedEnv.clientId === undefined) delete process.env.PAYPAL_CLIENT_ID;
    else process.env.PAYPAL_CLIENT_ID = savedEnv.clientId;
    if (savedEnv.clientSecret === undefined) delete process.env.PAYPAL_CLIENT_SECRET;
    else process.env.PAYPAL_CLIENT_SECRET = savedEnv.clientSecret;
  });
});

test('PayPal /paypal/create-order rejects packages below the $5.00 minimum', { timeout: 30000 }, async () => {
  const runId = Date.now();
  await withIdrPerUsd(19_100, async () => {
    const [user] = await db
      .insert(s.users)
      .values({ name: 'Tester Below Min', email: `tester-paypal-min-${runId}@test.dev` })
      .returning();
    const token = `test_paypal_min_session_${runId}`;
    await db.insert(s.sessions).values({
      userId: user.id,
      token,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const [pkgCheap] = await db
      .insert(s.packages)
      .values({
        name: `Cheap IDR Package ${runId}`,
        priceCents: 40_000, // ~ $2.09 base (< $5.00)
        currency: 'IDR',
        creditAllowance: 10_000_000,
        status: 'active',
      })
      .returning();

    const res = await app.request('/v1/payments/paypal/create-order', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ packageId: pkgCheap.id }),
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error?: { code?: string } };
    assert.equal(body.error?.code, 'paypal_below_minimum');

    const rows = await db.select({ id: s.payments.id }).from(s.payments).where(eq(s.payments.userId, user.id));
    assert.equal(rows.length, 0);
  });
});

test('Security Test 2: markPaymentIfOpen does NOT overwrite paid status', async () => {
  const runId = Date.now();

  const [user] = await db
    .insert(s.users)
    .values({ name: 'Paid User', email: `paid-${runId}@test.dev` })
    .returning();

  const [payment] = await db
    .insert(s.payments)
    .values({
      userId: user.id,
      provider: 'duitku',
      externalId: `morphic-paid-${runId}`,
      amountCents: 50000,
      currency: 'IDR',
      credits: 10000,
      status: 'paid',
      paidAt: new Date(),
    })
    .returning();

  const updated = await markPaymentIfOpen(payment.id, 'expired');
  assert.equal(updated, false);

  const [refreshed] = await db.select().from(s.payments).where(eq(s.payments.id, payment.id));
  assert.equal(refreshed?.status, 'paid');
});

test('Security Test 3: Duitku webhook returns 401 on invalid signature', async () => {
  process.env.DUITKU_MERCHANT_CODE = 'MERCHANT_TEST';
  process.env.DUITKU_API_KEY = 'KEY_TEST_SECRET';

  const res = await app.request('/webhooks/duitku', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      merchantCode: 'MERCHANT_TEST',
      amount: '50000',
      merchantOrderId: 'morphic-test-order-bad-sig',
      signature: 'invalid_md5_signature_hash',
    }).toString(),
  });

  assert.equal(res.status, 401);
  const data = await res.json();
  assert.equal(data.reason, 'invalid_signature');
});

test('Security Test 4: Amount mismatch in webhook returns 400 and grants 0 credits / ledger entries', async () => {
  process.env.DUITKU_MERCHANT_CODE = 'MERCHANT_TEST';
  process.env.DUITKU_API_KEY = 'KEY_TEST_SECRET';

  const runId = Date.now();
  const merchantOrderId = `morphic-amount-mismatch-${runId}`;

  const [user] = await db
    .insert(s.users)
    .values({ name: 'Mismatch User', email: `mismatch-${runId}@test.dev` })
    .returning();

  const [payment] = await db
    .insert(s.payments)
    .values({
      userId: user.id,
      provider: 'duitku',
      externalId: merchantOrderId,
      amountCents: 50000,
      currency: 'IDR',
      credits: 10000,
      status: 'pending',
    })
    .returning();

  const amountStr = '500';
  const signature = md5(`MERCHANT_TEST${amountStr}${merchantOrderId}KEY_TEST_SECRET`);

  const res = await app.request('/webhooks/duitku', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      merchantCode: 'MERCHANT_TEST',
      amount: amountStr,
      merchantOrderId,
      resultCode: '00',
      publisherOrderId: `pub_${runId}`,
      signature,
    }).toString(),
  });

  assert.equal(res.status, 400);
  const data = await res.json();
  assert.equal(data.reason, 'amount_mismatch');

  // Verify status remains pending and 0 credits added
  const [refreshed] = await db.select().from(s.payments).where(eq(s.payments.id, payment.id));
  assert.equal(refreshed?.status, 'pending');

  const balance = await getBalance(user.id);
  assert.equal(balance, 0);

  const ledgerEntries = await db
    .select()
    .from(s.creditLedger)
    .where(eq(s.creditLedger.reference, `payment:${payment.id}`));
  assert.equal(ledgerEntries.length, 0);
});

test('Outbound Test: createTransaction sends correct MD5 signature per Duitku docs', async () => {
  process.env.DUITKU_MERCHANT_CODE = 'DTEST';
  process.env.DUITKU_API_KEY = 'KEY_TEST_SECRET';

  let sentBody: any;
  const originalFetch = globalThis.fetch;
  const f = mock.method(globalThis, 'fetch', async (url: any, init: any) => {
    const urlStr = typeof url === 'string' ? url : url.toString();
    if (urlStr.includes('duitku.com')) {
      sentBody = JSON.parse(init.body);
      return new Response(
        JSON.stringify({
          statusCode: '00',
          statusMessage: 'SUCCESS',
          paymentUrl: 'https://sandbox.duitku.com/pay',
          reference: 'REF_TEST_123',
        }),
        { status: 200 },
      );
    }
    return originalFetch(url, init);
  });

  await createTransaction({
    merchantOrderId: 'order-md5-123',
    paymentAmount: 50000,
    productDetails: 'Morphic Test',
    email: 'test@morphic.dev',
    customerVaName: 'Test VA',
    callbackUrl: 'https://morphic.dev/webhooks/duitku',
    returnUrl: 'https://morphic.dev/dashboard',
  });

  f.mock.restore();

  const expectedSignature = md5('DTESTorder-md5-12350000KEY_TEST_SECRET');
  assert.equal(sentBody.signature, expectedSignature);
});

test('Outbound Test: checkTransactionStatus sends correct MD5 signature per Duitku docs', async () => {
  process.env.DUITKU_MERCHANT_CODE = 'DTEST';
  process.env.DUITKU_API_KEY = 'KEY_TEST_SECRET';

  let sentBody: any;
  const originalFetch = globalThis.fetch;
  const f = mock.method(globalThis, 'fetch', async (url: any, init: any) => {
    const urlStr = typeof url === 'string' ? url : url.toString();
    if (urlStr.includes('duitku.com')) {
      sentBody = JSON.parse(init.body);
      return new Response(
        JSON.stringify({
          merchantOrderId: 'order-chk-123',
          reference: 'REF123',
          amount: '50000',
          statusCode: '00',
          statusMessage: 'SUCCESS',
        }),
        { status: 200 },
      );
    }
    return originalFetch(url, init);
  });

  await checkTransactionStatus('order-chk-123');
  f.mock.restore();

  const expectedSignature = md5('DTESTorder-chk-123KEY_TEST_SECRET');
  assert.equal(sentBody.signature, expectedSignature);
});

test('Concurrency Test: Parallel webhook callbacks result in exactly 1 credit grant', { timeout: 30000 }, async () => {
  process.env.DUITKU_MERCHANT_CODE = 'MERCHANT_TEST';
  process.env.DUITKU_API_KEY = 'KEY_TEST_SECRET';

  const runId = Date.now();
  const merchantOrderId = `morphic-parallel-${runId}`;
  const amountStr = '50000';

  const [user] = await db
    .insert(s.users)
    .values({ name: 'Parallel User', email: `parallel-${runId}@test.dev` })
    .returning();

  const [payment] = await db
    .insert(s.payments)
    .values({
      userId: user.id,
      provider: 'duitku',
      externalId: merchantOrderId,
      amountCents: 50000,
      currency: 'IDR',
      credits: 10000,
      status: 'pending',
    })
    .returning();

  // Mock fetch for checkTransactionStatus inquiry (only for Duitku endpoints)
  const originalFetch = globalThis.fetch;
  const f = mock.method(globalThis, 'fetch', async (url: any, init: any) => {
    const urlStr = typeof url === 'string' ? url : url.toString();
    if (urlStr.includes('duitku.com')) {
      return new Response(
        JSON.stringify({
          merchantOrderId,
          reference: 'REF_PARALLEL',
          amount: amountStr,
          statusCode: '00',
          statusMessage: 'SUCCESS',
        }),
        { status: 200 },
      );
    }
    return originalFetch(url, init);
  });

  const signature = md5(`MERCHANT_TEST${amountStr}${merchantOrderId}KEY_TEST_SECRET`);
  const body = new URLSearchParams({
    merchantCode: 'MERCHANT_TEST',
    amount: amountStr,
    merchantOrderId,
    resultCode: '00',
    publisherOrderId: `pub_parallel_${runId}`,
    signature,
  }).toString();

  // Send 5 parallel webhooks
  await Promise.all(
    Array.from({ length: 5 }, () =>
      app.request('/webhooks/duitku', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
      }),
    ),
  );

  f.mock.restore();

  // Assert ledger has exactly 1 entry for this payment
  const ledgerEntries = await db
    .select()
    .from(s.creditLedger)
    .where(eq(s.creditLedger.reference, `payment:${payment.id}`));

  assert.equal(ledgerEntries.length, 1);

  // Assert final status is 'paid' and user balance is 10,000
  const [refreshed] = await db.select().from(s.payments).where(eq(s.payments.id, payment.id));
  assert.equal(refreshed?.status, 'paid');

  const balance = await getBalance(user.id);
  assert.equal(balance, 10000);
});

test('Security Test 6: verifyCallbackSignature calculates MD5 dynamically', () => {
  process.env.DUITKU_MERCHANT_CODE = 'MERCHANT_TEST_5';
  process.env.DUITKU_API_KEY = 'SECRET_KEY_TEST_5';

  const merchantCode = 'MERCHANT_TEST_5';
  const amount = '25000';
  const merchantOrderId = 'morphic-uuid-test-5';
  const apiKey = 'SECRET_KEY_TEST_5';

  const expectedMd5 = md5(`${merchantCode}${amount}${merchantOrderId}${apiKey}`);

  const valid = verifyCallbackSignature({
    merchantCode,
    amount,
    merchantOrderId,
    productDetail: 'Test',
    paymentCode: 'SP',
    resultCode: '00',
    reference: 'REF123',
    signature: expectedMd5,
  });

  assert.equal(valid, true);
});

test('Security Test 7: assertDuitkuConfig rejects mismatched NODE_ENV and DUITKU_ENV', () => {
  const prevNodeEnv = process.env.NODE_ENV;
  const prevDuitkuEnv = process.env.DUITKU_ENV;
  const restore = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };

  try {
    process.env.NODE_ENV = 'production';
    process.env.DUITKU_ENV = 'sandbox';
    assert.throws(() => assertDuitkuConfig(), /DUITKU_ENV must be set to "production"/);

    process.env.NODE_ENV = 'development';
    process.env.DUITKU_ENV = 'production';
    assert.throws(() => assertDuitkuConfig(), /DUITKU_ENV=production is not allowed outside production/);
  } finally {
    restore('NODE_ENV', prevNodeEnv);
    restore('DUITKU_ENV', prevDuitkuEnv);
  }
});

test('Security Test 8: assertDuitkuConfig rejects missing production channel configuration', () => {
  const previous = {
    node: process.env.NODE_ENV,
    duitkuEnv: process.env.DUITKU_ENV,
    primary: process.env.DUITKU_PRIMARY_PAYMENT_METHOD,
    backup: process.env.DUITKU_BACKUP_PAYMENT_METHOD,
    merchantCode: process.env.DUITKU_MERCHANT_CODE,
    apiKey: process.env.DUITKU_API_KEY,
  };
  const restore = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };

  try {
    process.env.NODE_ENV = 'production';
    process.env.DUITKU_ENV = 'production';
    process.env.DUITKU_MERCHANT_CODE = previous.merchantCode ?? 'test-merchant';
    process.env.DUITKU_API_KEY = previous.apiKey ?? 'test-key';
    delete process.env.DUITKU_PRIMARY_PAYMENT_METHOD;
    delete process.env.DUITKU_BACKUP_PAYMENT_METHOD;

    assert.throws(
      () => assertDuitkuConfig(),
      /DUITKU_PRIMARY_PAYMENT_METHOD is required for production/,
    );
  } finally {
    restore('NODE_ENV', previous.node);
    restore('DUITKU_ENV', previous.duitkuEnv);
    restore('DUITKU_PRIMARY_PAYMENT_METHOD', previous.primary);
    restore('DUITKU_BACKUP_PAYMENT_METHOD', previous.backup);
    restore('DUITKU_MERCHANT_CODE', previous.merchantCode);
    restore('DUITKU_API_KEY', previous.apiKey);
  }
});

test('Duitku config allows a production PayPal-only deployment without channel variables', () => {
  const previous = {
    node: process.env.NODE_ENV,
    duitkuEnv: process.env.DUITKU_ENV,
    primary: process.env.DUITKU_PRIMARY_PAYMENT_METHOD,
    backup: process.env.DUITKU_BACKUP_PAYMENT_METHOD,
    merchantCode: process.env.DUITKU_MERCHANT_CODE,
    apiKey: process.env.DUITKU_API_KEY,
  };
  const restore = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };

  try {
    process.env.NODE_ENV = 'production';
    process.env.DUITKU_ENV = 'production';
    delete process.env.DUITKU_PRIMARY_PAYMENT_METHOD;
    delete process.env.DUITKU_BACKUP_PAYMENT_METHOD;
    delete process.env.DUITKU_MERCHANT_CODE;
    delete process.env.DUITKU_API_KEY;

    assert.doesNotThrow(() => assertDuitkuConfig());
  } finally {
    restore('NODE_ENV', previous.node);
    restore('DUITKU_ENV', previous.duitkuEnv);
    restore('DUITKU_PRIMARY_PAYMENT_METHOD', previous.primary);
    restore('DUITKU_BACKUP_PAYMENT_METHOD', previous.backup);
    restore('DUITKU_MERCHANT_CODE', previous.merchantCode);
    restore('DUITKU_API_KEY', previous.apiKey);
  }
});

test('Duitku config rejects identical production channel variables', () => {
  const previous = {
    node: process.env.NODE_ENV,
    duitkuEnv: process.env.DUITKU_ENV,
    primary: process.env.DUITKU_PRIMARY_PAYMENT_METHOD,
    backup: process.env.DUITKU_BACKUP_PAYMENT_METHOD,
    merchantCode: process.env.DUITKU_MERCHANT_CODE,
    apiKey: process.env.DUITKU_API_KEY,
  };
  const restore = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };

  try {
    process.env.NODE_ENV = 'production';
    process.env.DUITKU_ENV = 'production';
    process.env.DUITKU_MERCHANT_CODE = 'test-merchant';
    process.env.DUITKU_API_KEY = 'test-key';
    process.env.DUITKU_PRIMARY_PAYMENT_METHOD = 'same';
    process.env.DUITKU_BACKUP_PAYMENT_METHOD = 'same';

    assert.throws(
      () => assertDuitkuConfig(),
      /DUITKU_PRIMARY_PAYMENT_METHOD and DUITKU_BACKUP_PAYMENT_METHOD must differ/,
    );
  } finally {
    restore('NODE_ENV', previous.node);
    restore('DUITKU_ENV', previous.duitkuEnv);
    restore('DUITKU_PRIMARY_PAYMENT_METHOD', previous.primary);
    restore('DUITKU_BACKUP_PAYMENT_METHOD', previous.backup);
    restore('DUITKU_MERCHANT_CODE', previous.merchantCode);
    restore('DUITKU_API_KEY', previous.apiKey);
  }
});

test('Duitku status check rejects malformed gateway responses', async () => {
  process.env.DUITKU_MERCHANT_CODE = 'DTEST';
  process.env.DUITKU_API_KEY = 'KEY_TEST_SECRET';

  const originalFetch = globalThis.fetch;
  const f = mock.method(globalThis, 'fetch', async (url: any, init: any) => {
    const urlStr = typeof url === 'string' ? url : url.toString();
    if (urlStr.includes('duitku.com')) {
      // Duitku error response returning HTTP 200 without statusCode or merchantOrderId
      return new Response(JSON.stringify({ Message: 'Merchant not found' }), { status: 200 });
    }
    return originalFetch(url, init);
  });

  await assert.rejects(
    () => checkTransactionStatus('morphic-bad-resp-123'),
    /Duitku checkTransaction unexpected response/,
  );

  f.mock.restore();
});

test('Duitku /create rejects unsupported paymentMethod and limits pending payments to 5', async () => {
  const runId = Date.now();

  const [user] = await db
    .insert(s.users)
    .values({ name: 'RateLimit User', email: `ratelimit-${runId}@test.dev` })
    .returning();

  const token = `test_ratelimit_session_${runId}`;
  await db.insert(s.sessions).values({
    userId: user.id,
    token,
    expiresAt: new Date(Date.now() + 3600_000),
  });

  const [pkg] = await db
    .insert(s.packages)
    .values({
      name: `IDR Package ${runId}`,
      priceCents: 50000,
      currency: 'IDR',
      creditAllowance: 10000,
      status: 'active',
    })
    .returning();

  // Test 9a: Unsupported payment method returns 400
  const badMethodRes = await app.request('/v1/payments/create', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ packageId: pkg.id, paymentMethod: 'INVALID_METHOD' }),
  });
  assert.equal(badMethodRes.status, 400);
  const badMethodData = await badMethodRes.json();
  assert.equal(badMethodData.error?.code, 'invalid_payment_method');

  const unsupportedMethodRes = await app.request('/v1/payments/create', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ packageId: pkg.id, paymentMethod: 'LQ' }),
  });
  assert.equal(unsupportedMethodRes.status, 400);
  const unsupportedMethodData = await unsupportedMethodRes.json();
  assert.equal(unsupportedMethodData.error?.code, 'invalid_payment_method');
  assert.equal(ALLOWED_DUITKU_PAYMENT_METHODS.has(DUITKU_PRIMARY_PAYMENT_METHOD), true);
  assert.equal(ALLOWED_DUITKU_PAYMENT_METHODS.has(DUITKU_BACKUP_PAYMENT_METHOD), true);
  assert.equal(ALLOWED_DUITKU_PAYMENT_METHODS.has('LQ'), false);

  // Test 9b: Insert 5 pending payments for user
  for (let i = 0; i < 5; i++) {
    await db.insert(s.payments).values({
      userId: user.id,
      provider: 'duitku',
      externalId: `morphic-pending-${runId}-${i}`,
      amountCents: 50000,
      currency: 'IDR',
      credits: 10000,
      status: 'pending',
    });
  }

  // 6th pending payment should be rejected with 429
  const rateLimitRes = await app.request('/v1/payments/create', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      packageId: pkg.id,
      paymentMethod: DUITKU_PRIMARY_PAYMENT_METHOD,
    }),
  });
  assert.equal(rateLimitRes.status, 429);
  const rateLimitData = await rateLimitRes.json();
  assert.equal(rateLimitData.error?.code, 'too_many_pending_payments');
});

test('Duitku /create applies a per-session request limiter', async (t) => {
  freezeRateWindow(t);
  const runId = Date.now();
  const [user] = await db
    .insert(s.users)
    .values({ name: 'Create RateLimit User', email: `create-ratelimit-${runId}@test.dev` })
    .returning();

  const token = `test_create_ratelimit_session_${runId}`;
  await db.insert(s.sessions).values({
    userId: user.id,
    token,
    expiresAt: new Date(Date.now() + 3600_000),
  });

  const request = () =>
    app.request('/v1/payments/create', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({}),
    });

  for (let i = 0; i < 5; i++) {
    const response = await request();
    assert.equal(response.status, 400);
    assert.equal(response.headers.get('x-ratelimit-limit-requests'), '5');
  }

  const limited = await request();
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).error?.code, 'rate_limit_exceeded');
  assert.equal(limited.headers.get('retry-after') !== null, true);
});

test('PayPal Rescue Test: /paypal/verify rescues failed/expired row if PayPal returns COMPLETED', { timeout: 30000 }, async () => {
  const runId = Date.now();

  const [user] = await db
    .insert(s.users)
    .values({ name: 'Rescue User', email: `rescue-${runId}@test.dev` })
    .returning();

  const token = `test_rescue_session_${runId}`;
  await db.insert(s.sessions).values({
    userId: user.id,
    token,
    expiresAt: new Date(Date.now() + 3600_000),
  });

  const [payment] = await db
    .insert(s.payments)
    .values({
      userId: user.id,
      provider: 'paypal',
      externalId: `PAYPAL-RESCUE-ORDER-${runId}`,
      amountCents: 1000,
      currency: 'USD',
      credits: 5000,
      status: 'failed', // Prematurely marked failed
    })
    .returning();

  const originalFetch = globalThis.fetch;
  const f = mock.method(globalThis, 'fetch', async (url: any, init: any) => {
    const urlStr = typeof url === 'string' ? url : url.toString();
    if (urlStr.includes('/v1/oauth2/token')) {
      return new Response(JSON.stringify({ access_token: 'MOCK_TOKEN', expires_in: 3600 }), { status: 200 });
    }
    if (urlStr.includes('/v2/checkout/orders/')) {
      return new Response(
        JSON.stringify({
          id: `PAYPAL-RESCUE-ORDER-${runId}`,
          status: 'COMPLETED',
          purchase_units: [{
            amount: { currency_code: 'USD', value: '10.00' },
            payments: { captures: [{ id: 'CAP_RESCUE_123', status: 'COMPLETED', amount: { currency_code: 'USD', value: '10.00' } }] }
          }],
        }),
        { status: 200 },
      );
    }
    return originalFetch(url, init);
  });

  const res = await app.request(`/v1/payments/paypal/verify/${payment.id}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });

  f.mock.restore();

  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.status, 'paid');
  assert.equal(data.recovered, true);

  const [refreshed] = await db.select().from(s.payments).where(eq(s.payments.id, payment.id));
  assert.equal(refreshed?.status, 'paid');
});

test('PayPal capture rejects payment on amount or currency mismatch', { timeout: 30000 }, async () => {
  const runId = Date.now();

  const [user] = await db
    .insert(s.users)
    .values({ name: 'Mismatch PayPal User', email: `mismatch-paypal-${runId}@test.dev` })
    .returning();

  const token = `test_mismatch_paypal_session_${runId}`;
  await db.insert(s.sessions).values({
    userId: user.id,
    token,
    expiresAt: new Date(Date.now() + 3600_000),
  });

  const [payment] = await db
    .insert(s.payments)
    .values({
      userId: user.id,
      provider: 'paypal',
      externalId: `PAYPAL-MISMATCH-ORDER-${runId}`,
      amountCents: 5000, // Expected $50.00 (5000 cents)
      currency: 'USD',
      credits: 10000,
      status: 'pending',
    })
    .returning();

  const originalFetch = globalThis.fetch;
  const f = mock.method(globalThis, 'fetch', async (url: any, init: any) => {
    const urlStr = typeof url === 'string' ? url : url.toString();
    if (urlStr.includes('/v1/oauth2/token')) {
      return new Response(JSON.stringify({ access_token: 'MOCK_TOKEN', expires_in: 3600 }), { status: 200 });
    }
    if (urlStr.includes('/v2/checkout/orders/')) {
      return new Response(
        JSON.stringify({
          id: `PAYPAL-MISMATCH-ORDER-${runId}`,
          status: 'COMPLETED',
          purchase_units: [{
            amount: { currency_code: 'USD', value: '5.00' }, // Only $5.00 (tampered!)
            payments: { captures: [{ id: 'CAP_MISMATCH_123', status: 'COMPLETED', amount: { currency_code: 'USD', value: '5.00' } }] }
          }],
        }),
        { status: 200 },
      );
    }
    return originalFetch(url, init);
  });

  const res = await app.request('/v1/payments/paypal/capture', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ orderId: payment.externalId, paymentId: payment.id }),
  });

  f.mock.restore();

  assert.equal(res.status, 202);
  const data = await res.json();
  assert.equal(data.status, 'pending');

  // T6: an amount/currency mismatch is no longer left silently `pending` — the row is parked in
  // `needs_review` so ops sees it, and no credits are granted either way.
  const [refreshed] = await db.select().from(s.payments).where(eq(s.payments.id, payment.id));
  assert.equal(refreshed?.status, 'needs_review');

  const balance = await getBalance(user.id);
  assert.equal(balance, 0);
});


test('Gift card: paid gift mints a single-use code instead of crediting the buyer; refund freezes it', async () => {
  const { processPaymentSuccess } = await import('@morphic/db/billing');
  const { transitionPayment } = await import('../../src/lib/payments/payment-state');
  const runId = Date.now();

  const [user] = await db
    .insert(s.users)
    .values({ name: 'Gift Buyer', email: `gift-${runId}@test.dev` })
    .returning();
  const token = `test_gift_session_${runId}`;
  await db.insert(s.sessions).values({ userId: user.id, token, expiresAt: new Date(Date.now() + 3600_000) });

  // Unknown design is rejected before any payment row exists
  const bad = await app.request('/v1/payments/create', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ packageId: '00000000-0000-0000-0000-000000000000', giftCard: { design: 'nope' } }),
  });
  assert.equal(bad.status, 400);
  assert.equal(((await bad.json()) as any).error.code, 'invalid_gift_card');

  const [payment] = await db
    .insert(s.payments)
    .values({
      userId: user.id,
      provider: 'duitku',
      externalId: `morphic-gift-${runId}`,
      amountCents: 50000,
      currency: 'IDR',
      credits: 25000,
      status: 'pending',
    })
    .returning();
  await db.insert(s.giftCards).values({ paymentId: payment.id, purchaserId: user.id, design: 'ember' });

  const res = await processPaymentSuccess(payment.id);
  assert.equal(res.success, true);
  assert.equal(await getBalance(user.id), 0, 'buyer balance must not change');

  const [gift] = await db.select().from(s.giftCards).where(eq(s.giftCards.paymentId, payment.id));
  const [code] = await db.select().from(s.redeemCodes).where(eq(s.redeemCodes.id, gift!.redeemCodeId!));
  assert.match(code!.code, /^MP-GIFT-[A-Z2-9]{12}$/);
  assert.equal(code!.creditAmount, 25000);
  assert.equal(code!.maxRedemptions, 1);
  assert.equal(code!.active, true);

  // Replay is idempotent: no second code
  assert.equal((await processPaymentSuccess(payment.id)).alreadyPaid, true);
  const codes = await db.select().from(s.redeemCodes).where(eq(s.redeemCodes.name, `Gift card (payment ${payment.id})`));
  assert.equal(codes.length, 1);

  await transitionPayment(payment.id, ['paid'], 'refunded');
  assert.deepEqual(await redeemAsNewUser(code!.code), { status: 400, code: 'invalid_code' }, 'refund must freeze the gift code');
});

/** Redeems through the API as a fresh user, so per-user limits never interfere. */
async function redeemAsNewUser(code: string): Promise<{ status: number; code?: string }> {
  const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const [user] = await db.insert(s.users).values({ name: 'Gift Recipient', email: `recipient-${tag}@test.dev` }).returning();
  const token = `test_recipient_${tag}`;
  await db.insert(s.sessions).values({ userId: user!.id, token, expiresAt: new Date(Date.now() + 3600_000) });
  const res = await app.request('/v1/redeem', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ code }),
  });
  return { status: res.status, code: ((await res.json()) as any).error?.code };
}

/** A paid gift card with its minted code. `setActive` is what the admin Enable/Disable button writes. */
async function paidGift() {
  const { processPaymentSuccess } = await import('@morphic/db/billing');
  const { transitionPayment } = await import('../../src/lib/payments/payment-state');
  const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const [buyer] = await db.insert(s.users).values({ name: 'Gift Buyer', email: `buyer-${tag}@test.dev` }).returning();
  const [payment] = await db
    .insert(s.payments)
    .values({ userId: buyer!.id, provider: 'duitku', externalId: `morphic-gift-${tag}`, amountCents: 50000, currency: 'IDR', credits: 25000, status: 'pending' })
    .returning();
  await db.insert(s.giftCards).values({ paymentId: payment!.id, purchaserId: buyer!.id, design: 'ember' });
  await processPaymentSuccess(payment!.id);
  const [gift] = await db.select().from(s.giftCards).where(eq(s.giftCards.paymentId, payment!.id));
  const [code] = await db.select().from(s.redeemCodes).where(eq(s.redeemCodes.id, gift!.redeemCodeId!));
  return {
    paymentId: payment!.id,
    code: code!.code,
    setActive: (active: boolean) => db.update(s.redeemCodes).set({ active }).where(eq(s.redeemCodes.id, code!.id)),
    dispute: () => transitionPayment(payment!.id, ['paid'], 'disputed'),
    winDispute: () => transitionPayment(payment!.id, ['disputed'], 'paid'),
  };
}

const refused = { status: 400, code: 'invalid_code' };

test('Gift card: an admin disable survives a dispute that is resolved back to paid', async () => {
  const gift = await paidGift();
  await gift.setActive(false);
  await gift.dispute();
  await gift.winDispute();
  assert.deepEqual(await redeemAsNewUser(gift.code), refused);
  await gift.setActive(true);
  assert.equal((await redeemAsNewUser(gift.code)).status, 200, 'an explicit enable works');
});

test('Gift card: a partially refunded payment blocks the code although the payment stays paid', async () => {
  const gift = await paidGift();
  // What a partial refund leaves behind: the amount accrues and the status does not move.
  await db.update(s.payments).set({ refundedAmountMinorUnits: 1 }).where(eq(s.payments.id, gift.paymentId));
  assert.deepEqual(await redeemAsNewUser(gift.code), refused);
  await gift.setActive(true);
  assert.deepEqual(await redeemAsNewUser(gift.code), refused, 'the admin switch does not unlock it');
});

test('Gift card: enabling a code does not unlock it while its payment is disputed', async () => {
  const gift = await paidGift();
  await gift.dispute();
  await gift.setActive(true);
  assert.deepEqual(await redeemAsNewUser(gift.code), refused);
});

test('Gift card: an untouched code is refused during a dispute and works once the dispute is won', async () => {
  const gift = await paidGift();
  await gift.dispute();
  assert.deepEqual(await redeemAsNewUser(gift.code), refused);
  await gift.winDispute();
  assert.equal((await redeemAsNewUser(gift.code)).status, 200);
});

async function untilRedeemWaitsForLock(): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const result = (await db.execute(sql`
      select count(*)::int as n from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock' and query like '%"gift_cards"%for share%'
    `)) as any;
    if (((result.rows ?? result)[0]?.n ?? 0) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail('the redeem never waited for the payment lock');
}

test('Gift card: a redeem arriving while a dispute is still committing waits for it and is refused', async () => {
  const gift = await paidGift();
  let pending!: ReturnType<typeof redeemAsNewUser>;
  await withTransaction(async (tx) => {
    await tx.update(s.payments).set({ status: 'disputed' }).where(eq(s.payments.id, gift.paymentId));
    pending = redeemAsNewUser(gift.code);
    // Commit only once the redeem is seen queueing for the lock, so it cannot simply arrive late and pass.
    await untilRedeemWaitsForLock();
  });
  assert.deepEqual(await pending, refused);
});
