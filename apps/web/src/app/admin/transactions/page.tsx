import { requireAdmin } from '@/lib/actions';
import { getServerTranslation } from '@/lib/i18n/server';
import { AutoRefresh } from '@/components/AutoRefresh';
import { readPageRequest } from '@/lib/pagination';
import { readTxFilters } from '@/lib/transaction-view';
import { loadTxPage, loadTxTotals } from './query';
import { TransactionsView } from './transactions-view';

const REFRESH_EVERY_MS = 15_000;

export default async function AdminTransactions({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireAdmin('finance:read');
  const { t, locale } = await getServerTranslation();
  const sp = await searchParams;
  const filters = readTxFilters(sp);
  const [totals, page] = await Promise.all([loadTxTotals(filters), loadTxPage(filters, readPageRequest(sp))]);

  return (
    <>
      <AutoRefresh intervalMs={REFRESH_EVERY_MS} />
      <TransactionsView filters={filters} totals={totals} page={page} n={sp.n} en={locale === 'en'} title={t.admin.transactions.title} />
    </>
  );
}
