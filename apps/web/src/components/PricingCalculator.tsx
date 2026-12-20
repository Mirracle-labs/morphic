'use client';

import { useState, useEffect } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { motion, animate, useMotionValue, useTransform } from 'framer-motion';
import { useTranslation } from '@/lib/i18n';
import { ArrowRight } from 'lucide-react';
import { BALANCE_CREDITS_PER_IDR, IDR_PER_1M_BASE_TOKENS } from '@morphic/shared/credits';
import { fmtCompact, fmtIdrPer1m, fmtMultiplier } from '@/lib/billing-format';
import { loginUrl } from '@/lib/safe-next';
import type { PublicModel } from '@/lib/models-data';

const EASE = [0.16, 1, 0.3, 1] as const;

const PRESETS = [0.5, 2, 10, 30, 80];

/** Smooth rolling price component matching Morphic PricingPlans */
function RollingNumber({ value, format }: { value: number; format: (v: number) => string }) {
  const mv = useMotionValue(value);
  const text = useTransform(mv, format);

  useEffect(() => {
    const c = animate(mv, value, { duration: 0.65, ease: EASE });
    return () => c.stop();
  }, [value, mv]);

  return <motion.span className="tabular-nums">{text}</motion.span>;
}

/** Monthly cost of a model at its live price. Indonesian pays in Rupiah, English sees USD, like Billing. */
export default function PricingCalculator({
  models,
  isLoggedIn = false,
  idrPerUsd,
}: {
  models: PublicModel[];
  isLoggedIn?: boolean;
  /** Checkout FX rate loaded server-side from app_settings.idr_per_usd. */
  idrPerUsd: number;
}) {
  const { locale } = useTranslation();
  const en = locale === 'en';

  // Start on a model priced at least 0.01x so ultra-budget models ($0.01-$0.02/1M) remain selectable as the default.
  const [selectedModelId, setSelectedModelId] = useState<string>(
    () => (models.find((m) => Number.isFinite(m.inputCreditsPer1m) && m.inputCreditsPer1m >= 10_000) ?? models[0])?.id ?? '',
  );
  const [inputMillions, setInputMillions] = useState<number>(10);
  const [outputMillions, setOutputMillions] = useState<number>(2);

  const selectedModel = models.find((m) => m.id === selectedModelId) ?? models[0];
  if (!selectedModel) return null;

  // 1 credit = 1 base token; a model's price is credits per 1M tokens.
  const credits = inputMillions * selectedModel.inputCreditsPer1m + outputMillions * selectedModel.outputCreditsPer1m;
  const packIdr = (credits / 1_000_000) * IDR_PER_1M_BASE_TOKENS;
  const balanceIdr = credits / BALANCE_CREDITS_PER_IDR;

  const money = (idr: number) =>
    en
      ? new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: idr < idrPerUsd ? 4 : 2 }).format(idr / idrPerUsd)
      : new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', maximumFractionDigits: 0 }).format(Math.round(idr));
  const millions = (n: number) => (en ? `${n}M` : `${n} juta`);
  const billing = '/dashboard/billing';

  const slider = (
    id: string,
    label: string,
    value: number,
    set: (v: number) => void,
  ) => (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <label htmlFor={id} className="text-sm font-semibold text-neutral-800">
          {label}
        </label>
        <span className="font-mono text-sm sm:text-base font-extrabold text-neutral-950 bg-neutral-100 px-3 py-1 rounded-xl tabular-nums">
          {millions(value)} {en ? 'tokens' : 'token'}
        </span>
      </div>
      <input
        type="range"
        id={id}
        min={0}
        max={100}
        step={0.5}
        value={value}
        onChange={(e) => set(parseFloat(e.target.value))}
        className="w-full h-2.5 bg-neutral-200/80 rounded-full appearance-none cursor-pointer accent-neutral-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950"
      />
      <div className="flex flex-wrap items-center gap-2">
        {PRESETS.map((preset) => (
          <button
            key={preset}
            type="button"
            onClick={() => set(preset)}
            aria-pressed={value === preset}
            className={`px-3 py-1.5 rounded-full text-xs font-mono font-semibold transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950 ${
              value === preset ? 'bg-neutral-950 text-white' : 'bg-neutral-100 text-neutral-600 hover:bg-neutral-200 hover:text-neutral-950'
            }`}
          >
            {millions(preset)}
          </button>
        ))}
      </div>
    </div>
  );

  return (
    <section className="relative z-10 py-20 lg:py-28 px-4 sm:px-6 lg:px-8 bg-[#fafafa] border-t border-neutral-200/80">
      <div className="max-w-5xl mx-auto">
        <motion.div
          initial={{ opacity: 0, y: 16 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true, margin: '-50px' }}
          transition={{ duration: 0.55, ease: EASE }}
          className="text-center max-w-3xl mx-auto mb-12 sm:mb-16"
        >
          <p suppressHydrationWarning className="mb-3 text-sm font-medium text-neutral-500">
            {en ? 'Cost calculator' : 'Kalkulator biaya'}
          </p>
          <h2 suppressHydrationWarning className="text-3xl sm:text-4xl lg:text-5xl font-heading font-extrabold tracking-tight text-neutral-950 text-balance">
            {en ? 'Estimate your monthly cost' : 'Hitung biaya bulanan Anda'}
          </h2>
          <p suppressHydrationWarning className="mt-4 text-neutral-600 font-body text-base sm:text-lg leading-relaxed max-w-2xl mx-auto text-balance">
            {en
              ? 'Pick a model and how many tokens you send and get back. Prices are the ones the gateway bills today.'
              : 'Pilih model dan jumlah token yang dikirim dan diterima. Harga diambil dari tarif gateway saat ini.'}
          </p>
        </motion.div>

        <motion.div
          initial={{ opacity: 0, y: 20 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true, margin: '-40px' }}
          transition={{ duration: 0.6, delay: 0.08, ease: EASE }}
          className="grid grid-cols-1 lg:grid-cols-12 gap-6 lg:gap-8 items-stretch"
        >
          <div className="lg:col-span-7 rounded-[26px] border border-neutral-200/90 bg-white p-6 sm:p-8 shadow-xs flex flex-col space-y-8">
            <div className="space-y-3">
              <label htmlFor="calc-model" className="text-sm font-semibold text-neutral-800">
                Model
              </label>
              <select
                id="calc-model"
                value={selectedModel.id}
                onChange={(e) => setSelectedModelId(e.target.value)}
                className="w-full min-h-11 rounded-xl border border-neutral-300 bg-white px-3 text-sm font-semibold text-neutral-950 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950"
              >
                {models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.maker}: {m.name}
                  </option>
                ))}
              </select>
              <p className="text-xs text-neutral-600 tabular-nums">
                {fmtMultiplier(selectedModel.inputCreditsPer1m, en)} · {fmtIdrPer1m(selectedModel.inputCreditsPer1m)} input
                {' · '}
                {fmtMultiplier(selectedModel.outputCreditsPer1m, en)} · {fmtIdrPer1m(selectedModel.outputCreditsPer1m)} output
              </p>
            </div>

            <div className="pt-6 border-t border-neutral-100">
              {slider('calc-input', en ? 'Input tokens / month' : 'Token input / bulan', inputMillions, setInputMillions)}
            </div>
            <div className="pt-6 border-t border-neutral-100">
              {slider('calc-output', en ? 'Output tokens / month' : 'Token output / bulan', outputMillions, setOutputMillions)}
            </div>
          </div>

          <div className="lg:col-span-5 rounded-[26px] border border-white/10 bg-[#0a0a0a] p-6 sm:p-8 text-white relative overflow-hidden flex flex-col justify-between shadow-[0_24px_60px_-20px_rgba(10,10,10,0.55)]">
            <div className="relative flex items-center gap-2.5 pb-6 border-b border-white/10">
              <span className="relative h-7 w-7 overflow-hidden rounded-lg">
                <Image src="/morphic-symbol.jpg" alt="" fill sizes="28px" className="object-cover scale-[1.9]" />
              </span>
              <span className="truncate text-sm font-semibold text-neutral-200">{selectedModel.name}</span>
            </div>

            <div className="relative py-6 my-auto" aria-live="polite">
              <div className="text-xs text-neutral-400 mb-2">
                {en ? 'Monthly cost with token packs' : 'Biaya bulanan dengan token pack'}
              </div>
              <div className="font-mono text-4xl sm:text-5xl font-extrabold tracking-tight text-white tabular-nums">
                <RollingNumber key={locale} value={packIdr} format={money} />
              </div>
              <div className="mt-2 text-xs text-neutral-400 tabular-nums">
                {fmtCompact(Math.ceil(credits), en)} {en ? 'credits' : 'kredit'}
              </div>
            </div>

            <dl className="relative space-y-3 pt-6 border-t border-white/10 text-xs">
              <div className="flex items-center justify-between gap-4 text-white font-medium">
                <dt>
                  Token pack
                  <span className="block text-[11px] font-normal text-neutral-400">{money(IDR_PER_1M_BASE_TOKENS)} {en ? 'per 1M credits' : 'per 1 juta kredit'}</span>
                </dt>
                <dd className="font-mono text-sm font-bold tabular-nums">{money(packIdr)}</dd>
              </div>
              <div className="flex items-center justify-between gap-4 text-neutral-300">
                <dt>
                  {en ? 'Balance top-up' : 'Isi saldo'}
                  <span className="block text-[11px] text-neutral-400">{money(1_000_000 / BALANCE_CREDITS_PER_IDR)} {en ? 'per 1M credits, never expires' : 'per 1 juta kredit, tidak hangus'}</span>
                </dt>
                <dd className="font-mono text-sm tabular-nums">{money(balanceIdr)}</dd>
              </div>
            </dl>

            <div className="relative pt-6 mt-6 border-t border-white/10">
              <Link
                href={isLoggedIn ? billing : loginUrl(billing)}
                className="inline-flex w-full items-center justify-center gap-2 rounded-full bg-white py-3 px-5 text-sm font-semibold text-neutral-950 transition-colors duration-200 hover:bg-neutral-200 group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-neutral-950"
              >
                <span>{en ? 'See plans' : 'Lihat paket'}</span>
                <ArrowRight className="h-4 w-4 transition-transform group-hover:translate-x-0.5" />
              </Link>
            </div>
          </div>
        </motion.div>
      </div>
    </section>
  );
}
