// What the admin transactions page shows for each payment status. No drizzle or server imports here.

export const TX_GROUPS = [
  { key: 'paid', statuses: ['paid'], en: 'Paid', id: 'Lunas', dot: 'bg-emerald-500' },
  { key: 'pending', statuses: ['pending', 'pending_paypal', 'capturing'], en: 'Waiting', id: 'Menunggu', dot: 'bg-amber-500' },
  { key: 'expired', statuses: ['expired'], en: 'Expired', id: 'Kedaluwarsa', dot: 'bg-neutral-400' },
  { key: 'failed', statuses: ['failed'], en: 'Failed', id: 'Gagal', dot: 'bg-red-500' },
  { key: 'review', statuses: ['needs_review', 'disputed', 'refunded'], en: 'Refund & review', id: 'Refund & tinjauan', dot: 'bg-violet-500' },
] as const;

export type TxGroup = (typeof TX_GROUPS)[number];
export type TxStatus = TxGroup['statuses'][number];

export const groupOf = (status: TxStatus): TxGroup => TX_GROUPS.find((g) => (g.statuses as readonly string[]).includes(status))!;

const STATUS_COPY: Record<TxStatus, { en: [string, string]; id: [string, string] }> = {
  paid: {
    en: ['Paid', 'Payment received and confirmed.'],
    id: ['Lunas', 'Pembayaran diterima dan sudah dikonfirmasi.'],
  },
  pending: {
    en: ['Waiting', 'The invoice exists, but no payment has been confirmed yet.'],
    id: ['Menunggu', 'Tagihan sudah dibuat, pembayaran belum dikonfirmasi.'],
  },
  pending_paypal: {
    en: ['Held by PayPal', 'PayPal has not released the payment yet.'],
    id: ['Ditahan PayPal', 'PayPal belum menyelesaikan pembayaran ini.'],
  },
  capturing: {
    en: ['Processing', 'The payment is being captured.'],
    id: ['Diproses', 'Pembayaran sedang diproses.'],
  },
  expired: {
    en: ['Expired', 'No payment was confirmed before the invoice was closed.'],
    id: ['Kedaluwarsa', 'Tidak ada pembayaran terkonfirmasi sampai tagihan ditutup.'],
  },
  failed: {
    en: ['Failed', 'The invoice could not be created, or the gateway rejected the payment.'],
    id: ['Gagal', 'Tagihan gagal dibuat atau pembayaran ditolak gateway.'],
  },
  refunded: {
    en: ['Refunded', 'The payment was returned to the buyer.'],
    id: ['Dikembalikan', 'Pembayaran sudah dikembalikan ke pembeli.'],
  },
  needs_review: {
    en: ['Needs review', 'The gateway result does not match. Check it by hand.'],
    id: ['Perlu ditinjau', 'Hasil dari gateway tidak cocok. Periksa manual.'],
  },
  disputed: {
    en: ['Disputed', 'The buyer opened a dispute.'],
    id: ['Disengketakan', 'Pembeli membuka sengketa.'],
  },
};

export function statusCopy(status: TxStatus, en: boolean): { label: string; hint: string } {
  const [label, hint] = STATUS_COPY[status][en ? 'en' : 'id'];
  return { label, hint };
}

/** USD is stored in cents, IDR in whole rupiah. */
export function fmtMoney(amount: number, currency: string): string {
  return currency === 'USD' ? `$${(amount / 100).toFixed(2)}` : `Rp${amount.toLocaleString('id-ID')}`;
}

export interface StatusTotal {
  status: TxStatus;
  currency: string;
  count: number;
  amount: number;
  refunded: number;
}

export interface GroupSummary {
  count: number;
  /** Formatted per currency, never added across currencies. */
  money: string;
}

/** Paid money is net of partial refunds; other groups show the invoice value. */
export function summarize(rows: StatusTotal[], group: TxGroup | null): GroupSummary {
  const byCurrency = new Map<string, number>();
  let count = 0;
  for (const r of rows) {
    if (group && groupOf(r.status) !== group) continue;
    count += r.count;
    const value = group?.key === 'paid' ? r.amount - r.refunded : r.amount;
    byCurrency.set(r.currency, (byCurrency.get(r.currency) ?? 0) + value);
  }
  const money = [...byCurrency].sort(([a], [b]) => a.localeCompare(b)).map(([c, v]) => fmtMoney(v, c)).join(' + ');
  return { count, money: money || 'Rp0' };
}

/** Share of finished invoices that were paid, or null when none has finished. */
export function paidRate(rows: StatusTotal[]): number | null {
  const n = (key: TxGroup['key']) => rows.reduce((sum, r) => (groupOf(r.status).key === key ? sum + r.count : sum), 0);
  const done = n('paid') + n('expired') + n('failed');
  return done === 0 ? null : Math.round((n('paid') / done) * 100);
}

export const TX_PERIODS = [
  { key: '24h', ms: 86_400_000, en: '24 hours', id: '24 jam' },
  { key: '7d', ms: 7 * 86_400_000, en: '7 days', id: '7 hari' },
  { key: '30d', ms: 30 * 86_400_000, en: '30 days', id: '30 hari' },
  { key: 'all', ms: null, en: 'All time', id: 'Semua' },
] as const;

export interface TxFilters {
  group: TxGroup | null;
  period: (typeof TX_PERIODS)[number];
  q: string;
}

export function readTxFilters(sp: Record<string, string | string[] | undefined>): TxFilters {
  const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
  return {
    group: TX_GROUPS.find((g) => g.key === one(sp.status)) ?? null,
    period: TX_PERIODS.find((p) => p.key === one(sp.period)) ?? TX_PERIODS[3],
    q: (one(sp.q) ?? '').trim().slice(0, 100),
  };
}

/** Query params for these filters; defaults are left out of the URL. */
export function txParams(f: TxFilters): Record<string, string | undefined> {
  return { status: f.group?.key, period: f.period.key === 'all' ? undefined : f.period.key, q: f.q || undefined };
}

export function fmtElapsed(ms: number, en: boolean): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return en ? `${s} sec` : `${s} detik`;
  const m = Math.round(s / 60);
  if (m < 60) return en ? `${m} min` : `${m} menit`;
  const h = Math.round(m / 60);
  return en ? `${h} h` : `${h} jam`;
}
