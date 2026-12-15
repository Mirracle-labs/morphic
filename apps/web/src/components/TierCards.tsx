'use client';

import { BALANCE_CREDITS_PER_IDR } from '@morphic/shared/credits';

export interface PoolCard {
  id: string;
  slug: string;
  displayName: string;
  description: string | null;
  descriptionId: string | null;
  inputCreditsPer1m: number;
  outputCreditsPer1m: number;
  cachedInputCreditsPer1m?: number | null;
  models: string[];
}

export function TierCards({ en, pools }: { en: boolean; pools: PoolCard[] }) {
  const compact = new Intl.NumberFormat(en ? 'en' : 'id-ID', { notation: 'compact', maximumFractionDigits: 1 });
  return (
    <div className="grid gap-3 md:grid-cols-3">
      {pools.map((pool) => {
        const inputIdr = Math.round(pool.inputCreditsPer1m / BALANCE_CREDITS_PER_IDR);
        const outputIdr = Math.round(pool.outputCreditsPer1m / BALANCE_CREDITS_PER_IDR);
        const showCached =
          pool.cachedInputCreditsPer1m != null && pool.cachedInputCreditsPer1m !== pool.inputCreditsPer1m;
        const cachedIdr = showCached
          ? Math.round(pool.cachedInputCreditsPer1m! / BALANCE_CREDITS_PER_IDR)
          : 0;
        const description = !en && pool.descriptionId ? pool.descriptionId : pool.description;
        return (
          <article key={pool.id} className="flex min-w-0 flex-col rounded-2xl border border-neutral-200 bg-white p-5">
            <div className="flex items-center justify-between gap-3">
              <h3 className="font-heading text-lg font-bold text-neutral-950">{pool.displayName}</h3>
            </div>
            {description && (
              <p suppressHydrationWarning className="mt-2 text-sm leading-relaxed text-neutral-700">{description}</p>
            )}

            <dl className="mt-4 space-y-1.5 border-t border-neutral-100 pt-4 text-sm tabular-nums">
              {(['input', 'output'] as const).map((k) => (
                <div key={k} className="flex items-baseline justify-between gap-3">
                  <dt className="text-neutral-600">{k === 'input' ? 'Input' : 'Output'} / 1M token</dt>
                  <dd suppressHydrationWarning className="text-right">
                    <span className="font-semibold text-neutral-950">
                      {compact.format(k === 'input' ? pool.inputCreditsPer1m : pool.outputCreditsPer1m)} {en ? 'credits' : 'kredit'}
                    </span>
                    <span className="block text-xs text-neutral-500">≈ Rp{(k === 'input' ? inputIdr : outputIdr).toLocaleString('id-ID')}</span>
                  </dd>
                </div>
              ))}
              {showCached && (
                <div className="flex items-baseline justify-between gap-3">
                  <dt className="text-neutral-600">{en ? 'Cached input' : 'Input cache'} / 1M token</dt>
                  <dd suppressHydrationWarning className="text-right">
                    <span className="font-semibold text-neutral-950">
                      {compact.format(pool.cachedInputCreditsPer1m!)} {en ? 'credits' : 'kredit'}
                    </span>
                    <span className="block text-xs text-neutral-500">≈ Rp{cachedIdr.toLocaleString('id-ID')}</span>
                  </dd>
                </div>
              )}
            </dl>

            <ul className="mt-4 space-y-1 border-t border-neutral-100 pt-3 text-xs text-neutral-800">
              {pool.models.length === 0 ? (
                <li suppressHydrationWarning className="text-neutral-500">{en ? 'No models yet' : 'Belum ada model'}</li>
              ) : (
                pool.models.map((name, index) => <li key={`${pool.id}-${name}-${index}`} className="truncate font-medium">{name}</li>)
              )}
            </ul>
          </article>
        );
      })}
    </div>
  );
}
