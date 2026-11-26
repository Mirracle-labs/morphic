import { and, eq, gte, ilike, inArray, or, sql, type SQL } from 'drizzle-orm';
import { db, schema as s } from '@morphic/db';
import { cursorAt, keyset, toPageBoth, type PageRequest } from '@/lib/pagination';
import type { StatusTotal, TxFilters } from '@/lib/transaction-view';

const TX_PAGE_SIZE = 10;

function scope(f: TxFilters): SQL[] {
  const where: SQL[] = [];
  if (f.period.ms) where.push(gte(s.payments.createdAt, new Date(Date.now() - f.period.ms)));
  if (f.q) {
    const like = `%${f.q.replace(/[%_\\]/g, '\\$&')}%`;
    where.push(or(ilike(s.users.email, like), ilike(s.payments.externalId, like), sql`${s.payments.id}::text ilike ${like}`)!);
  }
  return where;
}

/** Totals per status, for the period and search but not the status filter: they are the filter's labels. */
export async function loadTxTotals(f: TxFilters): Promise<StatusTotal[]> {
  return db
    .select({
      status: s.payments.status,
      currency: s.payments.currency,
      count: sql<number>`count(*)::int`,
      amount: sql<number>`coalesce(sum(${s.payments.amountCents}), 0)::float8`,
      refunded: sql<number>`coalesce(sum(${s.payments.refundedAmountMinorUnits}), 0)::float8`,
    })
    .from(s.payments)
    .leftJoin(s.users, eq(s.payments.userId, s.users.id))
    .where(and(...scope(f)))
    .groupBy(s.payments.status, s.payments.currency);
}

export async function loadTxPage(f: TxFilters, req: PageRequest) {
  const ks = keyset(s.payments.createdAt, s.payments.id, req);
  const rows = await db
    .select({
      id: s.payments.id,
      userEmail: s.users.email,
      userName: s.users.name,
      provider: s.payments.provider,
      externalId: s.payments.externalId,
      packageName: s.packages.name,
      amountCents: s.payments.amountCents,
      refunded: s.payments.refundedAmountMinorUnits,
      currency: s.payments.currency,
      credits: s.payments.credits,
      status: s.payments.status,
      captureId: s.payments.captureId,
      paidAt: s.payments.paidAt,
      checkedAt: s.payments.reconcileCheckedAt,
      createdAt: s.payments.createdAt,
      giftCardId: s.giftCards.id,
      cursorAt: cursorAt(s.payments.createdAt),
    })
    .from(s.payments)
    .leftJoin(s.users, eq(s.payments.userId, s.users.id))
    .leftJoin(s.packages, eq(s.payments.packageId, s.packages.id))
    .leftJoin(s.giftCards, eq(s.giftCards.paymentId, s.payments.id))
    .where(and(...scope(f), f.group ? inArray(s.payments.status, [...f.group.statuses]) : undefined, ks.where))
    .orderBy(...ks.orderBy)
    .limit(TX_PAGE_SIZE + 1);
  return toPageBoth(rows, req, TX_PAGE_SIZE);
}

export type TxPage = Awaited<ReturnType<typeof loadTxPage>>;
export type TxRow = TxPage['items'][number];
