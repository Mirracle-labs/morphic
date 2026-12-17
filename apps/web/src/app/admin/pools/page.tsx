import Link from 'next/link';
import { Layers } from 'lucide-react';
import { requireAdmin } from '@/lib/actions';
import { hasAdminPermission } from '@morphic/shared/admin-rbac';
import { getServerTranslation } from '@/lib/i18n/server';
import { loadPoolReport } from '@morphic/db/pool-report-db';
import { PERIODS, parsePeriod } from '../api-keys/period';
import { PoolsClient } from './pools-client';

export const dynamic = 'force-dynamic';

export default async function AdminPools({ searchParams }: { searchParams: Promise<{ period?: string }> }) {
  const admin = await requireAdmin('finance:read');
  const canWriteCatalog = hasAdminPermission(admin.role, 'catalog:write');
  const canWriteFinance = hasAdminPermission(admin.role, 'finance:write');
  const { locale } = await getServerTranslation();
  const en = locale === 'en';
  const { period, since } = parsePeriod((await searchParams).period);
  const days = period.ms ? Math.round(period.ms / 86_400_000) : null;
  const report = await loadPoolReport({ since, days });

  return (
    <div className="w-full space-y-6">
      <div className="flex flex-col gap-4 border-b border-neutral-200/80 pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="flex items-center gap-2 font-heading text-xl font-extrabold tracking-tight text-neutral-950 sm:text-2xl">
            <Layers className="h-5 w-5 text-neutral-700" />
            {en ? 'Pools' : 'Pool'}
          </h1>
          <p className="mt-0.5 text-xs text-neutral-500 sm:text-sm">
            {en
              ? 'Pool prices, member models, margin checks, real request costs and the IDR/USD cost rate.'
              : 'Harga pool, model anggota, cek margin, biaya request nyata, dan kurs biaya IDR/USD.'}
          </p>
        </div>
        <nav aria-label={en ? 'Period' : 'Periode'} className="inline-flex self-start rounded-xl border border-neutral-200 bg-white p-1 sm:self-auto">
          {PERIODS.map((p) => (
            <Link
              key={p.key}
              href={`/admin/pools?period=${p.key}`}
              scroll={false}
              aria-current={p.key === period.key ? 'page' : undefined}
              className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                p.key === period.key ? 'bg-neutral-950 text-white' : 'text-neutral-600 hover:text-neutral-950'
              }`}
            >
              {en ? p.en : p.id}
            </Link>
          ))}
        </nav>
      </div>

      <PoolsClient report={report} canWriteCatalog={canWriteCatalog} canWriteFinance={canWriteFinance} />
    </div>
  );
}
