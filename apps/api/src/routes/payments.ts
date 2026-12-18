import { Hono } from 'hono';
import { jsonBodyLimit, MANAGEMENT_MAX_BODY_BYTES } from '../middleware/body-limit';
import { cookieOriginGuard } from '../middleware/origin-check';
import { sessionAuth, denyKeyDerivedSession } from '../middleware/session-auth';
import { sessionRateLimit } from '../middleware/session-ratelimit';
import {
  handleCreatePayment,
  handleGetReceipt,
  handleGetPayment,
  handlePaypalCreateOrder,
  handlePaypalCapture,
  handlePaypalVerify,
  ALLOWED_DUITKU_PAYMENT_METHODS,
  invalidGiftCard,
  parseGiftCard,
  insertPayment,
  type GiftCard,
} from '../handlers/payments';

/**
 * Payments API Router
 * Handles Duitku (IDR) and PayPal (USD) payment gateway integrations,
 * checkout order creation, status polling, capture, and status verification.
 */
const payments = new Hono();

payments.use('*', jsonBodyLimit(MANAGEMENT_MAX_BODY_BYTES, '1MB'));
payments.use('*', cookieOriginGuard);
// Enforce session authentication for all payment routes
payments.use('*', sessionAuth);
payments.use('*', denyKeyDerivedSession);

// Creates a Duitku checkout invoice for a given packageId (IDR currency).
payments.post('/create', sessionRateLimit('payments-create', 5), handleCreatePayment);

// Returns a dynamically generated PDF receipt for a completed payment.
payments.get('/:id/receipt', handleGetReceipt);

// Poll payment status.
payments.get('/:id', handleGetPayment);

// Creates a PayPal checkout order for a given packageId (USD currency).
payments.post('/paypal/create-order', handlePaypalCreateOrder);

// Captures an approved PayPal order and credits the user's balance.
payments.post('/paypal/capture', sessionRateLimit('payments', 30), handlePaypalCapture);

// Rescues orders where the user completed approval in the PayPal popup
// but the browser was closed or network dropped before capture finished.
payments.get('/paypal/verify/:paymentId', handlePaypalVerify);

export {
  payments,
  ALLOWED_DUITKU_PAYMENT_METHODS,
  invalidGiftCard,
  parseGiftCard,
  insertPayment,
  type GiftCard,
};
