'use client';

import Image from 'next/image';
import { MODEL_TIERS, TIER_PRICE_IDR_PER_1M, tierCreditsPer1m, type ModelTier } from '@morphic/shared/credits';

// Makers each tier draws from (vendored LobeHub marks in public/logos). Marketing copy, not routing:
// which models bill at a tier is set per model in admin.
const TIER_INFO: Record<ModelTier, { en: string; id: string; brands: { label: string; logo: string }[] }> = {
  flash: {
    en: 'Fast, low-cost models for chat, extraction and high-volume jobs.',
    id: 'Model cepat dan hemat untuk chat, ekstraksi, dan pekerjaan volume besar.',
    brands: [
      { label: 'DeepSeek', logo: '/logos/deepseek-color.svg' },
      { label: 'NVIDIA Nemotron', logo: '/logos/nvidia-color.svg' },
      { label: 'Baidu', logo: '/logos/baidu-color.svg' },
      { label: 'Liquid', logo: '/logos/liquid.svg' },
      { label: 'Gemma', logo: '/logos/gemini-color.svg' },
    ],
  },
  thinking: {
    en: 'Reasoning models that work through code, math and multi-step tasks.',
    id: 'Model penalaran untuk kode, matematika, dan tugas bertahap.',
    brands: [
      { label: 'Qwen', logo: '/logos/qwen-color.svg' },
      { label: 'GLM', logo: '/logos/zhipu-color.svg' },
      { label: 'Kimi', logo: '/logos/kimi-color.svg' },
    ],
  },
  frontier: {
    en: 'The most capable models, including uncensored variants.',
    id: 'Model paling mampu, termasuk varian uncensored.',
    brands: [
      { label: 'OpenAI', logo: '/logos/openai.svg' },
      { label: 'DeepSeek', logo: '/logos/deepseek-color.svg' },
    ],
  },
};

// Cheapest first, so the cards read as a ladder.
const ORDER: ModelTier[] = ['flash', 'thinking', 'frontier'];

export function TierCards({ en, models }: { en: boolean; models?: Partial<Record<ModelTier, string[]>> }) {
  const compact = new Intl.NumberFormat(en ? 'en' : 'id-ID', { notation: 'compact', maximumFractionDigits: 1 });
  return (
    <div className="grid gap-3 md:grid-cols-3">
      {ORDER.filter((t) => MODEL_TIERS.includes(t)).map((tier) => {
        const info = TIER_INFO[tier];
        const credits = tierCreditsPer1m(tier);
        const idr = TIER_PRICE_IDR_PER_1M[tier];
        const names = models?.[tier];
        return (
          <article key={tier} className="flex flex-col rounded-2xl border border-neutral-200 bg-white p-5">
            <div className="flex items-center justify-between gap-3">
              <h3 className="font-heading text-lg font-bold capitalize text-neutral-950">{tier}</h3>
              <ul className="flex -space-x-1.5" aria-label={info.brands.map((b) => b.label).join(', ')}>
                {info.brands.map((b) => (
                  <li key={b.label} title={b.label} className="grid h-7 w-7 place-items-center rounded-full border border-neutral-200 bg-white">
                    <Image src={b.logo} alt="" width={16} height={16} unoptimized className="h-4 w-4" />
                  </li>
                ))}
              </ul>
            </div>
            <p suppressHydrationWarning className="mt-2 text-sm leading-relaxed text-neutral-700">{en ? info.en : info.id}</p>
            <p className="mt-2 text-xs text-neutral-600">{info.brands.map((b) => b.label).join(' · ')}</p>

            <dl className="mt-4 space-y-1.5 border-t border-neutral-100 pt-4 text-sm tabular-nums">
              {(['input', 'output'] as const).map((k) => (
                <div key={k} className="flex items-baseline justify-between gap-3">
                  <dt className="text-neutral-600">{k === 'input' ? 'Input' : 'Output'} / 1M token</dt>
                  <dd suppressHydrationWarning className="text-right">
                    <span className="font-semibold text-neutral-950">
                      {compact.format(k === 'input' ? credits.inputCreditsPer1m : credits.outputCreditsPer1m)} {en ? 'credits' : 'kredit'}
                    </span>
                    <span className="block text-xs text-neutral-500">≈ Rp{idr[k].toLocaleString('id-ID')}</span>
                  </dd>
                </div>
              ))}
            </dl>

            {names && (
              <ul className="mt-4 space-y-1 border-t border-neutral-100 pt-3 text-xs text-neutral-800">
                {names.length === 0 ? (
                  <li suppressHydrationWarning className="text-neutral-500">{en ? 'No models yet' : 'Belum ada model'}</li>
                ) : (
                  names.map((n) => <li key={n} className="truncate font-medium">{n}</li>)
                )}
              </ul>
            )}
          </article>
        );
      })}
    </div>
  );
}
