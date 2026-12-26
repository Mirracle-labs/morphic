'use client';

import Link from 'next/link';
import { AlertTriangle } from 'lucide-react';
import { useTranslation } from '@/lib/i18n';

export default function DashboardError({
  error,
  retry,
}: {
  error: unknown;
  retry: () => void;
}) {
  const { locale } = useTranslation();
  const isId = locale === 'id';
  const digest =
    error instanceof Error && 'digest' in error && typeof error.digest === 'string'
      ? error.digest
      : undefined;

  return (
    <div className="flex min-h-[50vh] items-center justify-center px-4 py-12">
      <div
        role="alert"
        className="max-w-lg w-full rounded-3xl border border-neutral-200 bg-white p-8 text-center shadow-xs"
      >
        <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-neutral-100 text-neutral-900">
          <AlertTriangle className="h-6 w-6" aria-hidden="true" />
        </div>
        <h2 className="font-heading text-xl font-extrabold tracking-tight text-neutral-950">
          {isId ? 'Gagal memuat halaman ini' : 'Could not load this view'}
        </h2>
        <p className="mt-2.5 text-sm leading-relaxed text-neutral-600">
          {isId
            ? 'Terjadi kendala saat memuat halaman dashboard ini. Saldo dan API key kamu aman.'
            : 'Something went wrong loading this dashboard page. Your balance and API keys are safe.'}
        </p>
        <div className="mt-6 flex flex-wrap items-center justify-center gap-2.5">
          <button
            type="button"
            onClick={() => retry()}
            className="inline-flex items-center justify-center rounded-full bg-neutral-950 px-5 py-2.5 text-sm font-semibold text-white hover:bg-neutral-800 transition-colors cursor-pointer"
          >
            {isId ? 'Coba lagi' : 'Try again'}
          </button>
          <Link
            href="/dashboard"
            className="inline-flex items-center justify-center rounded-full border border-neutral-300 bg-white px-5 py-2.5 text-sm font-semibold text-neutral-900 hover:bg-neutral-100 transition-colors"
          >
            {isId ? 'Kembali ke Ringkasan' : 'Back to Overview'}
          </Link>
        </div>
        {digest && (
          <p className="mt-5 font-mono text-[11px] text-neutral-500">Error ID: {digest}</p>
        )}
      </div>
    </div>
  );
}
