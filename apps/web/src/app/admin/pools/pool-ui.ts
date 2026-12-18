export const inputClass =
  'w-full px-3 py-2 text-xs rounded-xl border border-neutral-200 bg-neutral-50 text-neutral-900 placeholder:text-neutral-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950 disabled:opacity-60';

export const monoClass = `${inputClass} font-mono`;

export const cardClass = 'rounded-2xl border border-neutral-200/90 bg-white shadow-xs';

export const primaryBtnClass =
  'inline-flex items-center justify-center gap-1.5 rounded-xl bg-neutral-950 px-4 py-2 text-xs font-bold text-white hover:bg-neutral-800 cursor-pointer disabled:cursor-not-allowed disabled:opacity-50';

export const secondaryBtnClass =
  'inline-flex items-center justify-center gap-1.5 rounded-xl border border-neutral-200 bg-white px-3 py-2 text-xs font-semibold text-neutral-800 hover:bg-neutral-50 cursor-pointer disabled:cursor-not-allowed disabled:opacity-50';

export const dangerBtnClass =
  'inline-flex items-center justify-center gap-1.5 rounded-xl border border-red-200 bg-white px-3 py-2 text-xs font-semibold text-red-600 hover:bg-red-50 cursor-pointer disabled:cursor-not-allowed disabled:opacity-50';

export const thClass =
  'whitespace-nowrap px-3 py-2.5 text-left font-mono text-[10px] font-semibold uppercase tracking-wider text-neutral-500';

export const tdClass = 'px-3 py-2.5 align-top text-xs text-neutral-700';

export function fmtNum(value: number | null | undefined, en: boolean, maxDigits = 0): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return new Intl.NumberFormat(en ? 'en-US' : 'id-ID', { maximumFractionDigits: maxDigits }).format(value);
}

export function fmtCompact(value: number | null | undefined, en: boolean): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return new Intl.NumberFormat(en ? 'en-US' : 'id-ID', {
    notation: 'compact',
    maximumFractionDigits: 1,
  }).format(value);
}

export function fmtPct(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${value.toFixed(2)}%`;
}

export function fmtTime(iso: string): string {
  return `${iso.slice(0, 16).replace('T', ' ')} UTC`;
}
