import Link from 'next/link';
import { ChevronDown, CreditCard, Search } from 'lucide-react';
import { KeysetPager } from '@/components/KeysetPager';
import { keysetLinks } from '@/lib/page-numbers';
import { formatCredits } from '@/lib/utils';
import {
  TX_GROUPS,
  TX_PERIODS,
  fmtElapsed,
  fmtMoney,
  groupOf,
  paidRate,
  statusCopy,
  summarize,
  txParams,
  type StatusTotal,
  type TxFilters,
  type TxGroup,
} from '@/lib/transaction-view';
import type { TxPage, TxRow } from './query';

const PATH = '/admin/transactions';
const focus = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950';

function hrefFor(f: TxFilters): string {
  const qs = new URLSearchParams(Object.entries(txParams(f)).filter((e): e is [string, string] => !!e[1])).toString();
  return qs ? `${PATH}?${qs}` : PATH;
}

const when = (d: Date, en: boolean) =>
  `${d.toLocaleString(en ? 'en-GB' : 'id-ID', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' })} WIB`;

function Status({ status, en }: { status: TxRow['status']; en: boolean }) {
  return (
    <span className="inline-flex items-center gap-2 whitespace-nowrap text-xs font-medium text-neutral-800">
      <span className={`h-2 w-2 shrink-0 rounded-full ${groupOf(status).dot}`} aria-hidden="true" />
      {statusCopy(status, en).label}
    </span>
  );
}

function Field({ label, children, mono }: { label: string; children: React.ReactNode; mono?: boolean }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] text-neutral-500">{label}</dt>
      <dd className={`mt-0.5 break-all text-xs text-neutral-950 ${mono ? 'select-all font-mono' : 'font-medium'}`}>{children}</dd>
    </div>
  );
}

function Row({ p, en }: { p: TxRow; en: boolean }) {
  const none = en ? 'None' : 'Tidak ada';
  return (
    <details className="group">
      <summary
        className={`grid cursor-pointer list-none grid-cols-[1fr_auto_1rem] items-center gap-x-3 gap-y-1 px-4 py-3 hover:bg-neutral-50 sm:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)_7rem_9rem_1rem] sm:px-5 [&::-webkit-details-marker]:hidden ${focus} focus-visible:ring-inset`}
      >
        <span className="min-w-0">
          <span className="block truncate text-sm font-semibold text-neutral-950">{p.userEmail ?? '-'}</span>
          <span className="block truncate text-xs text-neutral-500">{when(p.createdAt, en)}</span>
        </span>
        <span className="hidden min-w-0 truncate text-xs text-neutral-600 sm:block">{p.packageName ?? '-'}</span>
        <span className="text-right text-sm font-semibold tabular-nums text-neutral-950">{fmtMoney(p.amountCents, p.currency)}</span>
        <span className="col-start-1 row-start-2 sm:col-start-auto sm:row-start-auto">
          <Status status={p.status} en={en} />
        </span>
        <ChevronDown
          className="col-start-3 row-start-1 h-4 w-4 text-neutral-400 transition-transform group-open:rotate-180 sm:col-start-auto sm:row-start-auto"
          aria-hidden="true"
        />
      </summary>
      <div className="border-t border-neutral-100 bg-neutral-50/60 px-4 py-4 sm:px-5">
        <p className="text-xs text-neutral-700">{statusCopy(p.status, en).hint}</p>
        <dl className="mt-4 grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-3">
          <Field label={en ? 'User' : 'Pengguna'}>{p.userName || p.userEmail || '-'}</Field>
          <Field label={en ? 'Package' : 'Paket'}>{p.packageName ?? none}</Field>
          <Field label={en ? 'Package credits' : 'Kredit paket'}>{formatCredits(p.credits)}</Field>
          <Field label="Gateway">{p.provider.toUpperCase()}</Field>
          <Field label={en ? 'Created' : 'Dibuat'}>{when(p.createdAt, en)}</Field>
          <Field label={en ? 'Paid' : 'Dibayar'}>
            {p.paidAt
              ? `${when(p.paidAt, en)} (${fmtElapsed(p.paidAt.getTime() - p.createdAt.getTime(), en)})`
              : en
                ? 'Not recorded'
                : 'Tidak tercatat'}
          </Field>
          {p.refunded > 0 && <Field label={en ? 'Refunded' : 'Dikembalikan'}>{fmtMoney(p.refunded, p.currency)}</Field>}
          {p.checkedAt && <Field label={en ? 'Last gateway check' : 'Terakhir dicek ke gateway'}>{when(p.checkedAt, en)}</Field>}
          {p.giftCardId && <Field label={en ? 'Type' : 'Jenis'}>Gift card</Field>}
          <Field label={en ? 'Gateway order ID' : 'ID order gateway'} mono>{p.externalId}</Field>
          <Field label={en ? 'Payment ID' : 'ID pembayaran'} mono>{p.id}</Field>
          {p.captureId && <Field label="Capture ID" mono>{p.captureId}</Field>}
        </dl>
      </div>
    </details>
  );
}

export function TransactionsView({
  filters,
  totals,
  page,
  n,
  en,
  title,
}: {
  filters: TxFilters;
  totals: StatusTotal[];
  page: TxPage;
  n?: string | string[];
  en: boolean;
  title: string;
}) {
  const rate = paidRate(totals);
  const filtered = Boolean(filters.group || filters.q || filters.period.key !== 'all');
  const tiles: { key: string; label: string; dot: string | null; group: TxGroup | null }[] = [
    { key: 'all', label: en ? 'All' : 'Semua', dot: null, group: null },
    ...TX_GROUPS.map((g) => ({ key: g.key, label: en ? g.en : g.id, dot: g.dot, group: g })),
  ];

  return (
    <div className="w-full space-y-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="flex items-center gap-2 font-heading text-xl font-extrabold tracking-tight text-neutral-950 sm:text-2xl">
            <CreditCard className="h-5 w-5 text-neutral-700" aria-hidden="true" />
            {title}
          </h1>
          <p className="mt-0.5 text-sm text-neutral-600">
            {rate === null
              ? en
                ? 'No finished invoices yet.'
                : 'Belum ada tagihan yang selesai.'
              : en
                ? `${rate}% of finished invoices were paid.`
                : `${rate}% tagihan yang selesai berhasil dibayar.`}
          </p>
        </div>
        <nav aria-label={en ? 'Period' : 'Periode'} className="flex rounded-xl border border-neutral-200 bg-white p-1">
          {TX_PERIODS.map((p) => {
            const active = p.key === filters.period.key;
            return (
              <Link
                key={p.key}
                href={hrefFor({ ...filters, period: p })}
                scroll={false}
                aria-current={active ? 'page' : undefined}
                className={`flex-1 whitespace-nowrap rounded-lg px-3 py-2 text-center text-xs font-semibold ${focus} ${active ? 'bg-neutral-950 text-white' : 'text-neutral-600 hover:text-neutral-950'}`}
              >
                {en ? p.en : p.id}
              </Link>
            );
          })}
        </nav>
      </div>

      <nav aria-label={en ? 'Filter by status' : 'Saring menurut status'} className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-6">
        {tiles.map(({ key, label, dot, group }) => {
          const active = filters.group === group;
          const sum = summarize(totals, group);
          return (
            <Link
              key={key}
              href={hrefFor({ ...filters, group })}
              scroll={false}
              aria-current={active ? 'page' : undefined}
              className={`min-w-0 rounded-xl border bg-white px-4 py-3 ${focus} ${active ? 'border-neutral-950 ring-1 ring-neutral-950' : 'border-neutral-200 hover:border-neutral-400'}`}
            >
              <span className="flex items-center gap-2 text-xs text-neutral-600">
                {dot && <span className={`h-2 w-2 shrink-0 rounded-full ${dot}`} aria-hidden="true" />}
                <span className="truncate">{label}</span>
              </span>
              <span className="mt-1 block text-2xl font-bold tabular-nums text-neutral-950">{sum.count}</span>
              <span className="block text-xs tabular-nums text-neutral-600">
                {sum.money}
                {group === null && (en ? ' invoiced' : ' ditagih')}
                {group?.key === 'paid' && (en ? ' received' : ' masuk')}
              </span>
            </Link>
          );
        })}
      </nav>

      <form method="get" action={PATH} role="search" className="flex gap-2">
        {filters.group && <input type="hidden" name="status" value={filters.group.key} />}
        {filters.period.key !== 'all' && <input type="hidden" name="period" value={filters.period.key} />}
        <label className="relative min-w-0 flex-1">
          <span className="sr-only">{en ? 'Search email or order ID' : 'Cari email atau ID order'}</span>
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-neutral-500" aria-hidden="true" />
          <input
            key={filters.q}
            type="search"
            name="q"
            defaultValue={filters.q}
            maxLength={100}
            placeholder={en ? 'Email or order ID' : 'Email atau ID order'}
            className={`h-10 w-full rounded-xl border border-neutral-300 bg-white pl-9 pr-3 text-sm text-neutral-950 placeholder:text-neutral-500 ${focus}`}
          />
        </label>
        <button type="submit" className={`h-10 shrink-0 cursor-pointer rounded-xl bg-neutral-950 px-4 text-sm font-semibold text-white hover:bg-neutral-800 ${focus} focus-visible:ring-offset-2`}>
          {en ? 'Search' : 'Cari'}
        </button>
        {filtered && (
          <Link href={PATH} scroll={false} className={`inline-flex h-10 shrink-0 items-center rounded-xl border border-neutral-300 bg-white px-3 text-sm font-semibold text-neutral-950 hover:border-neutral-950 ${focus}`}>
            Reset
          </Link>
        )}
      </form>

      <div className="divide-y divide-neutral-100 overflow-hidden rounded-2xl border border-neutral-200 bg-white">
        {page.items.length === 0 ? (
          <p className="px-5 py-10 text-center text-sm text-neutral-600">
            {filtered
              ? en
                ? 'No transactions match these filters.'
                : 'Tidak ada transaksi yang cocok dengan filter ini.'
              : en
                ? 'No transactions yet.'
                : 'Belum ada transaksi.'}
          </p>
        ) : (
          page.items.map((p) => <Row key={p.id} p={p} en={en} />)
        )}
      </div>
      <KeysetPager {...keysetLinks({ path: PATH, params: txParams(filters), n, ...page })} en={en} />
    </div>
  );
}
