import type { Context } from 'hono';
import { randomUUID } from 'node:crypto';
import { db, withTransaction, schema as s } from '@morphic/db';
import { markPaymentIfOpen } from '@morphic/db/billing';
import { fulfilPayment } from '../lib/notify';
import { rateLimitStore } from '../ratelimit';
import { buildReceiptPdf } from '../lib/payments/receipt-pdf';
import {
  isPaypalEligiblePackage,
  PAYPAL_MIN_USD_CENTS,
  packagePriceIdr,
  packagePriceUsdCents,
} from '@morphic/shared/credits';
import { giftCardInputSchema } from '@morphic/shared/types';
import { eq, and, inArray, sql, gt } from 'drizzle-orm';
import {
  createTransaction,
  DUITKU_BACKUP_PAYMENT_METHOD,
  DUITKU_PRIMARY_PAYMENT_METHOD,
  isDuitkuConfigured,
} from '../lib/payments/duitku';
import * as paypal from '../lib/payments/paypal';
import {
  DUITKU_PAYMENT_TTL_MINUTES,
  DUITKU_EXPIRE_AFTER_MS,
  settleDuitkuPayment,
  settlePaypalPayment,
} from '../lib/payments/paypal-reconcile';
import { transitionPayment, saveCaptureId, flagPaymentNeedsReview } from '../lib/payments/payment-state';
import { getIdrPerUsd } from '../lib/app-settings';

// Duitku QRIS channels are merchant-configurable; primary is used by default.
export const ALLOWED_DUITKU_PAYMENT_METHODS = new Set([
  DUITKU_PRIMARY_PAYMENT_METHOD,
  DUITKU_BACKUP_PAYMENT_METHOD,
].filter(Boolean));

export const invalidGiftCard = {
  error: { message: 'invalid gift card', type: 'invalid_request_error', code: 'invalid_gift_card' },
} as const;

/** Optional `giftCard` body field: absent → normal top-up, present → validated or 'invalid'. */
export function parseGiftCard(raw: unknown) {
  if (raw === undefined || raw === null) return null;
  const parsed = giftCardInputSchema.safeParse(raw);
  return parsed.success ? parsed.data : ('invalid' as const);
}

export type GiftCard = Exclude<ReturnType<typeof parseGiftCard>, 'invalid' | null>;

/** Insert the pending payment, plus its gift card row in the same transaction when gifting. */
export async function insertPayment(values: typeof s.payments.$inferInsert, gift: GiftCard | null) {
  if (!gift) return (await db.insert(s.payments).values(values).returning())[0]!;
  return withTransaction(async (tx) => {
    const [payment] = await tx.insert(s.payments).values(values).returning();
    await tx.insert(s.giftCards).values({
      paymentId: payment.id,
      purchaserId: values.userId,
      design: gift.design,
      recipientEmail: gift.recipientEmail ?? null,
    });
    return payment as typeof s.payments.$inferSelect;
  });
}

/**
 * Creates a Duitku checkout invoice for a given packageId (IDR currency).
 */
export async function handleCreatePayment(c: Context): Promise<Response> {
  const { userId } = c.get('userSession');

  if (!DUITKU_PRIMARY_PAYMENT_METHOD || !isDuitkuConfigured()) {
    return c.json(
      {
        error: {
          message: 'Duitku payment configuration is incomplete',
          type: 'server_error',
          code: 'payment_channel_not_configured',
        },
      },
      503,
    );
  }

  let body: { packageId?: string; paymentMethod?: string; giftCard?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json(
      { error: { message: 'invalid json body', type: 'invalid_request_error', code: 'invalid_json' } },
      400,
    );
  }

  const { packageId, paymentMethod } = body;
  const gift = parseGiftCard(body.giftCard);
  if (gift === 'invalid') return c.json(invalidGiftCard, 400);
  if (!packageId) {
    return c.json(
      { error: { message: 'packageId is required', type: 'invalid_request_error', code: 'missing_package_id' } },
      400,
    );
  }

  if (paymentMethod && !ALLOWED_DUITKU_PAYMENT_METHODS.has(paymentMethod)) {
    return c.json(
      { error: { message: 'unsupported payment method', type: 'invalid_request_error', code: 'invalid_payment_method' } },
      400,
    );
  }

  if (process.env.NODE_ENV === 'production') {
    if (!process.env.NEXT_PUBLIC_APP_URL || !process.env.NEXT_PUBLIC_API_URL) {
      throw new Error('NEXT_PUBLIC_APP_URL and NEXT_PUBLIC_API_URL must be configured when NODE_ENV=production');
    }
  }

  const oneHourAgo = new Date(Date.now() - 60 * 60_000);
  const [pendingRow] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(s.payments)
    .where(
      and(
        eq(s.payments.userId, userId),
        inArray(s.payments.status, ['pending', 'pending_paypal', 'capturing', 'failed', 'expired']),
        gt(s.payments.createdAt, oneHourAgo),
      ),
    );

  if ((pendingRow?.count ?? 0) >= 5) {
    return c.json(
      { error: { message: 'too many pending payments', type: 'invalid_request_error', code: 'too_many_pending_payments' } },
      429,
    );
  }

  const [pkg] = await db
    .select()
    .from(s.packages)
    .where(and(eq(s.packages.id, packageId), eq(s.packages.status, 'active')))
    .limit(1);

  if (!pkg) {
    return c.json(
      { error: { message: 'package not found or inactive', type: 'invalid_request_error', code: 'package_not_found' } },
      404,
    );
  }

  if (!pkg.priceCents || pkg.priceCents <= 0) {
    return c.json(
      { error: { message: 'package has no price set', type: 'invalid_request_error', code: 'package_no_price' } },
      400,
    );
  }

  if (pkg.currency !== 'IDR' && pkg.currency !== 'USD') {
    return c.json(
      { error: { message: 'unsupported package currency', type: 'invalid_request_error', code: 'invalid_currency' } },
      400,
    );
  }

  // Gift cards carry plain credits; a model-bound package has no credit-code equivalent.
  if (gift && pkg.modelId) return c.json(invalidGiftCard, 400);

  const idrPerUsd = await getIdrPerUsd();
  const amountIDR = packagePriceIdr(pkg.priceCents, pkg.currency, idrPerUsd);

  const [user] = await db
    .select({ name: s.users.name, email: s.users.email })
    .from(s.users)
    .where(eq(s.users.id, userId))
    .limit(1);

  if (!user) {
    return c.json(
      { error: { message: 'user not found', type: 'auth_error', code: 'user_not_found' } },
      401,
    );
  }

  const openDuitku = await db
    .select()
    .from(s.payments)
    .where(and(eq(s.payments.userId, userId), eq(s.payments.provider, 'duitku'), eq(s.payments.status, 'pending')));
  for (const prev of openDuitku) {
    try {
      await settleDuitkuPayment(prev, { expireIfUnpaid: true });
    } catch (err) {
      console.error(`[payments/create] could not settle previous payment ${prev.id}:`, err);
      await markPaymentIfOpen(prev.id, 'expired');
    }
  }

  const merchantOrderId = `morphic-${randomUUID()}`;

  const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? 'http://localhost:3000';
  const apiUrl = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:8787';

  const payment = await insertPayment(
    {
      userId,
      provider: 'duitku',
      externalId: merchantOrderId,
      packageId: pkg.id,
      amountCents: amountIDR,
      currency: 'IDR',
      credits: pkg.creditAllowance ?? 0,
      status: 'pending',
    },
    gift,
  );

  let duitkuResult;
  try {
    const customerVaName = ((user.name || user.email.split('@')[0] || 'Customer') as string).slice(0, 20);
    duitkuResult = await createTransaction({
      merchantOrderId,
      paymentAmount: amountIDR,
      paymentMethod: paymentMethod ?? DUITKU_PRIMARY_PAYMENT_METHOD,
      productDetails: gift ? `Morphic Gift Card — ${pkg.name}` : `Morphic Credits — ${pkg.name}`,
      email: user.email.slice(0, 50),
      customerVaName,
      callbackUrl: `${apiUrl}/webhooks/duitku`,
      returnUrl: gift ? `${appUrl}/dashboard/redeem` : `${appUrl}/dashboard/billing?ref=${payment.id}`,
      expiryPeriod: DUITKU_PAYMENT_TTL_MINUTES,
    });
  } catch (err: unknown) {
    const e = err as Error;
    console.error('[payments/create] Duitku createTransaction error:', e?.message ?? e);
    await markPaymentIfOpen(payment.id, 'failed');

    return c.json(
      { error: { message: 'payment gateway error', type: 'server_error', code: 'gateway_error' } },
      502,
    );
  }

  const expiresAt = new Date(payment.createdAt.getTime() + DUITKU_PAYMENT_TTL_MINUTES * 60_000).toISOString();

  return c.json({
    paymentId: payment.id,
    merchantOrderId,
    paymentUrl: duitkuResult.paymentUrl,
    qrString: duitkuResult.qrString,
    reference: duitkuResult.reference,
    amountIDR,
    expiresAt,
    package: {
      id: pkg.id,
      name: pkg.name,
      creditAllowance: pkg.creditAllowance,
    },
  });
}

/**
 * PDF receipt for the caller's own paid payment.
 */
export async function handleGetReceipt(c: Context): Promise<Response> {
  const { userId } = c.get('userSession');
  const paymentId = c.req.param('id');
  const notFound = () =>
    c.json({ error: { message: 'paid payment not found', type: 'invalid_request_error', code: 'payment_not_found' } }, 404);
  if (!paymentId || !/^[0-9a-f-]{36}$/i.test(paymentId)) return notFound();

  const [row] = await db
    .select({
      id: s.payments.id,
      externalId: s.payments.externalId,
      provider: s.payments.provider,
      amountCents: s.payments.amountCents,
      currency: s.payments.currency,
      credits: s.payments.credits,
      status: s.payments.status,
      paidAt: s.payments.paidAt,
      createdAt: s.payments.createdAt,
      packageName: s.packages.name,
      userName: s.users.name,
      userEmail: s.users.email,
    })
    .from(s.payments)
    .innerJoin(s.users, eq(s.users.id, s.payments.userId))
    .leftJoin(s.packages, eq(s.packages.id, s.payments.packageId))
    .where(
      and(
        eq(s.payments.id, paymentId),
        eq(s.payments.userId, userId),
        inArray(s.payments.status, ['paid', 'refunded', 'disputed']),
      ),
    )
    .limit(1);
  if (!row) return notFound();

  const paidAt = row.paidAt ?? row.createdAt;
  const amount = row.currency === 'USD' ? `USD ${(row.amountCents / 100).toFixed(2)}` : `Rp ${row.amountCents.toLocaleString('id-ID')}`;
  const statusLabel =
    row.status === 'refunded'
      ? 'DIKEMBALIKAN / REFUNDED'
      : row.status === 'disputed'
        ? 'SENGKETA / DISPUTED'
        : 'LUNAS / PAID';
  const pdf = buildReceiptPdf(
    'Kuitansi pembayaran / Payment receipt',
    [
      ['Nomor kuitansi', row.id.slice(0, 8).toUpperCase()],
      ['Tanggal bayar', `${paidAt.toLocaleString('id-ID', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Asia/Jakarta' })} WIB`],
      ['Ditagihkan kepada', `${row.userName} <${row.userEmail}>`],
      ['Paket', row.packageName ?? 'Isi ulang kredit'],
      ['Kredit', row.credits.toLocaleString('id-ID')],
      ['Jumlah dibayar', amount],
      ['Metode bayar', row.provider === 'paypal' ? 'PayPal' : row.provider === 'duitku' ? 'Duitku' : row.provider],
      ['ID transaksi gateway', row.externalId],
      ['Status', statusLabel],
    ],
    `Dokumen ini diterbitkan secara elektronik oleh Morphic dan sah tanpa tanda tangan. Ref ${row.id}`,
  );

  return c.body(new Uint8Array(pdf), 200, {
    'Content-Type': 'application/pdf',
    'Content-Disposition': `attachment; filename="receipt-morphic-${row.id.slice(0, 8)}.pdf"`,
    'Cache-Control': 'private, no-store',
  });
}

/**
 * Poll payment status. Returns DB status + optionally refreshes from Duitku gateway.
 */
export async function handleGetPayment(c: Context): Promise<Response> {
  const { userId } = c.get('userSession');
  const paymentId = c.req.param('id');
  if (!paymentId) {
    return c.json(
      { error: { message: 'payment not found', type: 'invalid_request_error', code: 'payment_not_found' } },
      404,
    );
  }

  const [payment] = await db
    .select()
    .from(s.payments)
    .where(and(eq(s.payments.id, paymentId), eq(s.payments.userId, userId)))
    .limit(1);

  if (!payment) {
    return c.json(
      { error: { message: 'payment not found', type: 'invalid_request_error', code: 'payment_not_found' } },
      404,
    );
  }

  // If pending Duitku payment, poll status with 10s throttle window and amount check
  if (payment.status === 'pending' && payment.provider === 'duitku') {
    const now = Date.now();
    if ((await rateLimitStore.increment(`poll:duitku:${paymentId}:${Math.floor(now / 10_000)}`, 20)) === 1) {
      try {
        const pastTtl = now - payment.createdAt.getTime() > DUITKU_EXPIRE_AFTER_MS;
        const next = await settleDuitkuPayment(payment, { expireIfUnpaid: pastTtl });
        if (next === 'paid') {
          payment.status = 'paid';
          payment.paidAt = new Date();
        } else if (next === 'expired') {
          payment.status = 'expired';
        }
      } catch (err: unknown) {
        const e = err as Error;
        console.error(`[payments/${paymentId}] duitku poll error:`, e?.message ?? e);
      }
    }
  }

  return c.json({
    id: payment.id,
    status: payment.status,
    provider: payment.provider,
    amountCents: payment.amountCents,
    currency: payment.currency,
    credits: payment.credits,
    paidAt: payment.paidAt?.toISOString() ?? null,
    createdAt: payment.createdAt.toISOString(),
    expiresAt:
      payment.provider === 'duitku'
        ? new Date(payment.createdAt.getTime() + DUITKU_PAYMENT_TTL_MINUTES * 60_000).toISOString()
        : null,
  });
}

/**
 * Creates a PayPal order for a given packageId (USD currency).
 */
export async function handlePaypalCreateOrder(c: Context): Promise<Response> {
  const { userId } = c.get('userSession');

  let body: { packageId?: string; giftCard?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json(
      { error: { message: 'invalid json body', type: 'invalid_request_error', code: 'invalid_json' } },
      400,
    );
  }

  const { packageId } = body;
  const gift = parseGiftCard(body.giftCard);
  if (gift === 'invalid') return c.json(invalidGiftCard, 400);
  if (!packageId) {
    return c.json(
      { error: { message: 'packageId is required', type: 'invalid_request_error', code: 'missing_package_id' } },
      400,
    );
  }

  // Rate limit active pending payments per user (max 5 pending rows created in the last 1 hour)
  const oneHourAgo = new Date(Date.now() - 60 * 60_000);
  const [pendingRow] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(s.payments)
    .where(
      and(
        eq(s.payments.userId, userId),
        inArray(s.payments.status, ['pending', 'pending_paypal', 'capturing', 'failed', 'expired']),
        gt(s.payments.createdAt, oneHourAgo),
      ),
    );

  if ((pendingRow?.count ?? 0) >= 5) {
    return c.json(
      { error: { message: 'too many pending payments created recently', type: 'invalid_request_error', code: 'too_many_pending_payments' } },
      429,
    );
  }

  const [pkg] = await db
    .select()
    .from(s.packages)
    .where(and(eq(s.packages.id, packageId), eq(s.packages.status, 'active')))
    .limit(1);

  if (!pkg) {
    return c.json(
      { error: { message: 'package not found or inactive', type: 'invalid_request_error', code: 'package_not_found' } },
      404,
    );
  }

  if (!pkg.priceCents || pkg.priceCents <= 0) {
    return c.json(
      { error: { message: 'package has no price set', type: 'invalid_request_error', code: 'package_no_price' } },
      400,
    );
  }

  if (pkg.currency !== 'IDR' && pkg.currency !== 'USD') {
    return c.json(
      { error: { message: 'unsupported package currency', type: 'invalid_request_error', code: 'invalid_currency' } },
      400,
    );
  }

  if (gift && pkg.modelId) return c.json(invalidGiftCard, 400);

  // Determine USD cents amount (IDR packages converted at app_settings.idr_per_usd)
  const idrPerUsd = await getIdrPerUsd();
  const usdAmountCents = packagePriceUsdCents(pkg.priceCents, pkg.currency, idrPerUsd);
  if (!isPaypalEligiblePackage(pkg.priceCents, pkg.currency, idrPerUsd) || usdAmountCents < PAYPAL_MIN_USD_CENTS) {
    return c.json(
      {
        error: {
          message: 'package is below the $5.00 PayPal minimum',
          type: 'invalid_request_error',
          code: 'paypal_below_minimum',
        },
      },
      400,
    );
  }
  const paymentCurrency = 'USD' as const;

  const idempotencyKey = randomUUID();

  const payment = await insertPayment(
    {
      userId,
      provider: 'paypal',
      externalId: `temp:${idempotencyKey}`,
      packageId: pkg.id,
      amountCents: usdAmountCents,
      currency: paymentCurrency,
      credits: pkg.creditAllowance ?? 0,
      status: 'pending',
    },
    gift,
  );

  const amountStr = paypal.centsToPaypalAmount(payment.amountCents);

  let paypalResult;
  try {
    paypalResult = await paypal.createOrder({
      amount: amountStr,
      currency: paymentCurrency,
      paymentId: payment.id,
      idempotencyKey,
    });
  } catch (err: unknown) {
    const e = err as Error;
    console.error('[payments/paypal/create-order] PayPal error:', e?.message ?? e);
    await markPaymentIfOpen(payment.id, 'failed');

    return c.json(
      { error: { message: 'payment gateway error', type: 'server_error', code: 'gateway_error' } },
      502,
    );
  }

  await db
    .update(s.payments)
    .set({ externalId: paypalResult.orderId })
    .where(eq(s.payments.id, payment.id));

  return c.json({
    paymentId: payment.id,
    orderId: paypalResult.orderId,
    approveUrl: paypalResult.approveUrl,
  });
}

/**
 * Captures an approved PayPal order and grants credits atomically upon success.
 */
export async function handlePaypalCapture(c: Context): Promise<Response> {
  const { userId } = c.get('userSession');

  let body: { orderId?: string; paymentId?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json(
      { error: { message: 'invalid json body', type: 'invalid_request_error', code: 'invalid_json' } },
      400,
    );
  }

  const { orderId, paymentId } = body;
  if (!orderId || !paymentId) {
    return c.json(
      { error: { message: 'orderId and paymentId are required', type: 'invalid_request_error', code: 'missing_params' } },
      400,
    );
  }

  const [payment] = await db
    .select()
    .from(s.payments)
    .where(and(eq(s.payments.id, paymentId), eq(s.payments.userId, userId)))
    .limit(1);

  if (!payment) {
    return c.json(
      { error: { message: 'payment not found', type: 'invalid_request_error', code: 'payment_not_found' } },
      404,
    );
  }

  if (payment.provider !== 'paypal') {
    return c.json(
      { error: { message: 'payment provider mismatch', type: 'invalid_request_error', code: 'provider_mismatch' } },
      400,
    );
  }

  if (payment.externalId !== orderId) {
    return c.json(
      { error: { message: 'orderId mismatch', type: 'invalid_request_error', code: 'order_mismatch' } },
      400,
    );
  }

  if (payment.status === 'paid') {
    return c.json({ success: true, alreadyPaid: true, credits: payment.credits });
  }

  if (payment.status === 'failed' || payment.status === 'expired') {
    console.warn(`[payments/paypal/capture] reviving ${payment.status} payment ${paymentId} — local state disagreed with PayPal, attempting rescue`);
  }
  const claimed = await transitionPayment(
    paymentId,
    ['pending', 'pending_paypal', 'failed', 'expired'],
    'capturing',
  );

  if (!claimed) {
    const [current] = await db
      .select()
      .from(s.payments)
      .where(eq(s.payments.id, paymentId))
      .limit(1);

    if (current?.status === 'capturing') {
      let outcome: Awaited<ReturnType<typeof settlePaypalPayment>> = null;
      try {
        outcome = await settlePaypalPayment(current, { expireIfUnpaid: false });
      } catch (err: unknown) {
        const e = err as Error;
        console.error(`[payments/paypal/capture] settle after claim collision failed for ${paymentId}:`, e?.message ?? e);
      }
      if (outcome === 'paid') {
        return c.json({ success: true, credits: payment.credits, alreadyPaid: false });
      }
      return c.json({ status: 'processing', message: 'A capture for this order is already in progress.' }, 202);
    }

    if (current?.status === 'paid') {
      return c.json({ success: true, credits: current.credits, alreadyPaid: true });
    }

    return c.json(
      { error: { message: `payment cannot be captured from status ${current?.status ?? 'unknown'}`, type: 'invalid_request_error', code: 'invalid_status' } },
      409,
    );
  }

  // Execute PayPal captureOrder with fallback to getOrder if ORDER_ALREADY_CAPTURED happens
  let paypalOrder: paypal.PayPalParsedOrder;
  try {
    paypalOrder = await paypal.captureOrder(orderId, paymentId);
  } catch (err: unknown) {
    if (paypal.isAlreadyCapturedError(err)) {
      console.log(`[payments/paypal/capture] order ${orderId} already captured on PayPal side, fetching order details`);
      try {
        paypalOrder = await paypal.getOrder(orderId);
      } catch {
        return c.json({ status: 'processing', message: 'Payment is being verified.' }, 202);
      }
    } else if (paypal.isInstrumentDeclinedError(err)) {
      await transitionPayment(paymentId, ['capturing'], 'pending');
      return c.json(
        { error: { message: 'payment instrument declined — try another payment method', type: 'invalid_request_error', code: 'instrument_declined' } },
        422,
      );
    } else if (paypal.isDefinitiveClientError(err)) {
      await transitionPayment(paymentId, ['capturing'], 'pending');
      return c.json(
        { error: { message: 'paypal rejected the capture', type: 'invalid_request_error', code: 'capture_rejected' } },
        409,
      );
    } else {
      const e = err as Error;
      console.error('[payments/paypal/capture] indeterminate capture error:', e?.message ?? e);
      return c.json({ status: 'processing', message: 'Payment is being verified.' }, 202);
    }
  }

  const flagReview = async (reason: string) => {
    await flagPaymentNeedsReview(payment, {
      reason,
      orderId: paypalOrder.orderId,
      customId: paypalOrder.customId,
      amount: paypalOrder.amount,
      currency: paypalOrder.currency,
    });
    return c.json({ status: 'pending', message: 'Payment is being verified.' }, 202);
  };

  if (paypalOrder.effectiveStatus === 'paid') {
    if (!paypal.capturedOrderMatches(paypalOrder, payment)) {
      return flagReview('amount/currency/order-binding mismatch on capture');
    }

    if (paypalOrder.captureId) await saveCaptureId(paymentId, paypalOrder.captureId);

    const res = await fulfilPayment(paymentId);
    if (res.success) {
      return c.json({
        success: true,
        credits: payment.credits,
        alreadyPaid: res.alreadyPaid,
      });
    }

    return c.json(
      { error: { message: 'credit grant error', type: 'server_error' } },
      500,
    );
  } else if (paypalOrder.effectiveStatus === 'refunded') {
    return flagReview('capture refunded before credits were granted');
  } else if (paypalOrder.effectiveStatus === 'pending_paypal') {
    await markPaymentIfOpen(paymentId, 'pending_paypal');

    return c.json({
      status: 'pending_paypal',
      message: 'Payment is under review by PayPal. Credits will be added once approved.',
    });
  } else if (paypalOrder.effectiveStatus === 'failed') {
    await markPaymentIfOpen(paymentId, 'failed');

    return c.json(
      { error: { message: `payment status is ${paypalOrder.captureStatus ?? paypalOrder.orderStatus}`, type: 'invalid_request_error', code: 'payment_declined' } },
      400,
    );
  } else {
    return c.json({
      status: 'processing',
      paypalStatus: paypalOrder.orderStatus,
      message: 'Payment is processing on PayPal.',
    }, 202);
  }
}

/**
 * Verification route with rescue support for failed/expired rows and 10s polling throttle.
 */
export async function handlePaypalVerify(c: Context): Promise<Response> {
  const { userId } = c.get('userSession');
  const paymentId = c.req.param('paymentId');
  if (!paymentId) {
    return c.json(
      { error: { message: 'paypal payment not found', type: 'invalid_request_error', code: 'payment_not_found' } },
      404,
    );
  }

  const [payment] = await db
    .select()
    .from(s.payments)
    .where(and(eq(s.payments.id, paymentId), eq(s.payments.userId, userId)))
    .limit(1);

  if (!payment || payment.provider !== 'paypal') {
    return c.json(
      { error: { message: 'paypal payment not found', type: 'invalid_request_error', code: 'payment_not_found' } },
      404,
    );
  }

  if (payment.status === 'paid') {
    return c.json({ status: 'paid', credits: payment.credits });
  }

  // Throttle PayPal order lookup (one per payment per 10s, shared across instances)
  if ((await rateLimitStore.increment(`poll:paypal:${paymentId}:${Math.floor(Date.now() / 10_000)}`, 20)) === 1) {
    try {
      const order = await paypal.getOrder(payment.externalId);

      if (order.effectiveStatus === 'paid') {
        if (!paypal.capturedOrderMatches(order, payment)) {
          await flagPaymentNeedsReview(payment, {
            reason: 'amount/currency/order-binding mismatch on verify',
            orderId: order.orderId,
            customId: order.customId,
            amount: order.amount,
            currency: order.currency,
          });
          return c.json({ status: 'pending', message: 'Payment is being verified.' });
        }

        if (order.captureId) await saveCaptureId(paymentId, order.captureId);

        const res = await fulfilPayment(paymentId);
        if (res.success) {
          payment.status = 'paid';
          payment.paidAt = new Date();
          return c.json({ status: 'paid', recovered: true, credits: payment.credits });
        }
      } else if (order.effectiveStatus === 'expired') {
        await markPaymentIfOpen(paymentId, 'expired');
        payment.status = 'expired';
      } else if (order.effectiveStatus === 'pending_paypal') {
        await markPaymentIfOpen(paymentId, 'pending_paypal');
        payment.status = 'pending_paypal';
      } else if (order.effectiveStatus === 'failed') {
        await markPaymentIfOpen(paymentId, 'failed');
        payment.status = 'failed';
      }
    } catch (err: unknown) {
      const e = err as Error;
      console.error(`[payments/paypal/verify/${paymentId}] error:`, e?.message ?? e);
    }
  }

  return c.json({ status: payment.status });
}
