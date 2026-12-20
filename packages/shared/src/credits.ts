export interface ModelPricing {
  inputCreditsPer1m: number;
  outputCreditsPer1m: number;
  /** Cached input price; null/undefined means same as inputCreditsPer1m. */
  cachedInputCreditsPer1m?: number | null;
}

export interface ReservationInput {
  promptTokens: number;
  requestedMaxTokens: number | null;
  modelContextLength: number;
  hardReserveCap: number;
  pricing: ModelPricing;
}

export function estimatePromptTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Conservative prompt-size estimate used ONLY to size the credit reservation. Settlement clamps the
 * charge to the reservation, so under-estimating dense text (CJK, code) under-bills. UTF-8 bytes / 3
 * over-reserves ASCII text (refunded at settle) and covers CJK. Do not use for display or settlement.
 */
export function estimatePromptTokensForReservation(text: string): number {
  return Math.ceil(new TextEncoder().encode(text).length / 3);
}

export function tokensToCredits(tokens: number, creditsPer1m: number): number {
  return Math.ceil((tokens * creditsPer1m) / 1_000_000);
}

export function reserveOutputCap(input: ReservationInput): number {
  const cap = Math.min(
    input.requestedMaxTokens ?? input.modelContextLength,
    input.modelContextLength,
    input.hardReserveCap,
  );
  return Math.max(cap, 0);
}

export function estimateReservation(input: ReservationInput): number {
  const inputCredits = tokensToCredits(input.promptTokens, input.pricing.inputCreditsPer1m);
  const outputCredits = tokensToCredits(
    reserveOutputCap(input),
    input.pricing.outputCreditsPer1m,
  );
  return inputCredits + outputCredits;
}

/** Clamp reported cached input tokens to a non-negative integer no larger than the prompt. */
export function clampCachedTokens(promptTokens: number, cachedTokens: number): number {
  const prompt = Number.isFinite(promptTokens) ? Math.max(0, Math.trunc(promptTokens)) : 0;
  const cached = Number.isFinite(cachedTokens) ? Math.max(0, Math.trunc(cachedTokens)) : 0;
  return Math.min(prompt, cached);
}

export interface SettledChargeInput {
  promptTokens: number;
  completionTokens: number;
  cachedTokens?: number;
  pricing: ModelPricing;
  status: 'success' | 'error' | 'partial';
  estimatedCredits: number;
  unlimitedPass: boolean;
}

/**
 * The single source of truth for the credits reported to clients and stored in
 * `usage_records.credits_consumed`. `settle` and response handlers both call this:
 * unlimited passes and error rows charge 0; otherwise actual usage is clamped to the
 * reservation estimate (never more than reserved) with cached input clamped safely.
 */
export function computeSettledCharge(input: SettledChargeInput): number {
  if (input.unlimitedPass || input.status === 'error') return 0;
  const cachedTokens = clampCachedTokens(input.promptTokens, input.cachedTokens ?? 0);
  const actual = actualUsageCredits(
    input.promptTokens,
    input.completionTokens,
    input.pricing,
    cachedTokens,
  );
  return Math.min(actual, input.estimatedCredits);
}

export function actualUsageCredits(
  promptTokens: number,
  completionTokens: number,
  pricing: ModelPricing,
  cachedTokens = 0,
): number {
  const cached = clampCachedTokens(promptTokens, cachedTokens);
  const inputRate = pricing.inputCreditsPer1m;
  const cachedRate = pricing.cachedInputCreditsPer1m;
  // With no cache (or no distinct cached rate), keep one ceiling over the full prompt exactly as before.
  const splitCached =
    cached > 0 &&
    typeof cachedRate === 'number' &&
    Number.isFinite(cachedRate) &&
    cachedRate >= 0 &&
    cachedRate !== inputRate;
  const promptCredits = splitCached
    ? tokensToCredits(promptTokens - cached, inputRate) + tokensToCredits(cached, cachedRate)
    : tokensToCredits(promptTokens, inputRate);
  return promptCredits + tokensToCredits(completionTokens, pricing.outputCreditsPer1m);
}

/**
 * Fallback checkout FX rate when the admin-editable `app_settings.idr_per_usd` row is missing.
 * Callers should pass the loaded rate explicitly; this constant keeps legacy callers and missing-row
 * paths at the last reviewed default.
 */
export const IDR_PER_USD = 19_100;

// 1 credit = 1 base token (1x). A model's price is credits per 1M tokens, so its multiplier is
// price / 1M: a 1M-token Claude reply at 520x burns 520M credits.

/** Token-pack rate that defines 1x: 1M base tokens = Rp 4.000 (10M = Rp 40.000). */
export const IDR_PER_1M_BASE_TOKENS = 4_000;
/** Pay-as-you-go balance top-up: Rp 1 buys this many credits (~Rp 4.098/1M, slightly dearer than packs). */
export const BALANCE_CREDITS_PER_IDR = 244;

/** Sell price over upstream cost. */
export const PRICE_MARKUP = 1.3;
/** Token packs expire this long after purchase unless the package sets its own duration. */
export const TOKEN_PACK_HOURS = 24 * 30;
/** Unlimited passes only for models whose output multiplier stays at or under this. */
export const UNLIMITED_MAX_OUTPUT_MULTIPLIER = 8;
/** Minimum total PayPal checkout price (cents) allowed ($5.00). */
export const PAYPAL_MIN_USD_CENTS = 500;
/** PayPal percentage fee passed through to buyers (5%). */
export const PAYPAL_FEE_RATE = 0.05;
/** PayPal fixed fee passed through to buyers ($0.35, in cents). */
export const PAYPAL_FEE_FIXED_CENTS = 35;
/**
 * Unlimited passes meter input-equivalent tokens against their fair-use cap: an input token is 1,
 * an output token counts at the model's own output/input price ratio. A day's cap then costs the
 * same upstream whatever the prompt/completion mix, so a pass priced above its input cost cannot
 * lose money on output-heavy use. Equal input/output prices meter raw tokens, as before.
 */
export function passPricing(p: ModelPricing): ModelPricing {
  const ratio = p.inputCreditsPer1m > 0 ? Math.max(1, p.outputCreditsPer1m / p.inputCreditsPer1m) : 1;
  return { inputCreditsPer1m: 1_000_000, outputCreditsPer1m: Math.ceil(1_000_000 * ratio) };
}

export const multiplier = (creditsPer1m: number) => creditsPer1m / 1_000_000;

/** Upstream USD per 1M tokens → credits per 1M at cost (no markup). */
export const costCreditsPer1m = (usdPer1m: number, idrPerUsd: number = IDR_PER_USD): number => {
  if (!Number.isFinite(usdPer1m) || usdPer1m < 0 || !Number.isFinite(idrPerUsd) || idrPerUsd <= 0) {
    throw new RangeError('costCreditsPer1m requires a finite non-negative usdPer1m and finite positive idrPerUsd');
  }
  const scaled = Math.ceil((usdPer1m * idrPerUsd * 1_000_000) / IDR_PER_1M_BASE_TOKENS);
  if (!Number.isFinite(scaled)) {
    throw new RangeError('costCreditsPer1m overflowed to non-finite value');
  }
  return scaled;
};

/** Sell price from upstream cost (credits per 1M), allowing sub-1x models while staying >= 1. */
export const sellCreditsPer1m = (costPer1m: number): number => {
  if (!Number.isFinite(costPer1m) || costPer1m < 0) {
    throw new RangeError('sellCreditsPer1m requires a finite non-negative costPer1m');
  }
  const scaled = Math.ceil(costPer1m * PRICE_MARKUP);
  if (!Number.isFinite(scaled)) {
    throw new RangeError('sellCreditsPer1m overflowed to non-finite value');
  }
  return Math.max(1, scaled);
};

/** Package price in Rupiah (`priceCents` holds whole Rupiah for IDR, cents for USD). */
export function packagePriceIdr(
  priceCents: number,
  currency: string | null | undefined,
  idrPerUsd: number = IDR_PER_USD,
): number {
  return currency === 'IDR' || !currency ? priceCents : Math.round((priceCents / 100) * idrPerUsd);
}

/** Base package price in USD cents before PayPal fee pass-through or minimum checkout floor. */
export function packageBaseUsdCents(
  priceCents: number,
  currency: string | null | undefined,
  idrPerUsd: number = IDR_PER_USD,
): number {
  return currency === 'USD' ? priceCents : Math.round((priceCents / idrPerUsd) * 100);
}

/** Share of a fee-inclusive PayPal total that is the pre-fee price, as an integer percent (95). */
export const PAYPAL_KEEP_PERCENT = Math.round((1 - PAYPAL_FEE_RATE) * 100);

/** Apply PayPal fee pass-through (+5% + $0.35), rounded up using exact integer math. */
export function addPaypalFeeCents(baseUsdCents: number): number {
  return Math.ceil(((baseUsdCents + PAYPAL_FEE_FIXED_CENTS) * 100) / PAYPAL_KEEP_PERCENT);
}

/**
 * Inverse of `addPaypalFeeCents`: the pre-fee USD cents inside a fee-inclusive PayPal total.
 * Exact for every total `addPaypalFeeCents` can return, so revenue reports can drop the pass-through.
 */
export function removePaypalFeeCents(feeInclusiveCents: number): number {
  return Math.max(0, Math.floor((feeInclusiveCents * PAYPAL_KEEP_PERCENT) / 100) - PAYPAL_FEE_FIXED_CENTS);
}

/** True when a package's fee-inclusive PayPal checkout price meets the $5.00 minimum. */
export function isPaypalEligiblePackage(
  priceCents: number | null | undefined,
  currency: string | null | undefined,
  idrPerUsd: number = IDR_PER_USD,
): boolean {
  if (!priceCents || priceCents <= 0) return false;
  return addPaypalFeeCents(packageBaseUsdCents(priceCents, currency, idrPerUsd)) >= PAYPAL_MIN_USD_CENTS;
}

/**
 * Package price in USD cents for PayPal checkout: base USD cents with +5% + $0.35 fee
 * pass-through, never below PayPal's $5.00 floor (applies to both USD and IDR packages).
 * Do not pass an already fee-inclusive `payments.amountCents` into this helper.
 */
export function packagePriceUsdCents(
  priceCents: number,
  currency: string | null | undefined,
  idrPerUsd: number = IDR_PER_USD,
): number {
  const baseUsdCents = packageBaseUsdCents(priceCents, currency, idrPerUsd);
  return Math.max(PAYPAL_MIN_USD_CENTS, addPaypalFeeCents(baseUsdCents));
}
