'use client';

import Link from 'next/link';
import { AlertTriangle } from 'lucide-react';
import { useTranslation } from '@/lib/i18n';

export default function AppError({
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
    <main className="min-h-screen bg-[#fafafa] text-neutral-900 flex items-center justify-center px-4 py-16">
      <div
        role="alert"
        className="max-w-md w-full rounded-3xl border border-neutral-200 bg-white p-8 sm:p-10 text-center shadow-xs"
      >
        <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-neutral-100 text-neutral-900">
          <AlertTriangle className="h-6 w-6" aria-hidden="true" />
        </div>
        <h1 className="font-heading text-2xl font-extrabold tracking-tight text-neutral-950">
          {isId ? 'Terjadi kesalahan' : 'Something went wrong'}
        </h1>
        <p className="mt-3 text-sm leading-relaxed text-neutral-600">
          {isId
            ? 'Gagal memuat halaman ini. Silakan coba lagi sebentar lagi.'
            : 'An unexpected error occurred while loading this page. Please try again in a moment.'}
        </p>
        <div className="mt-7 flex flex-wrap items-center justify-center gap-2.5">
          <button
            type="button"
            onClick={() => retry()}
            className="inline-flex items-center justify-center rounded-full bg-neutral-950 px-5 py-2.5 text-sm font-semibold text-white hover:bg-neutral-800 transition-colors cursor-pointer"
          >
            {isId ? 'Coba lagi' : 'Try again'}
          </button>
          <Link
            href="/"
            className="inline-flex items-center justify-center rounded-full border border-neutral-300 bg-white px-5 py-2.5 text-sm font-semibold text-neutral-900 hover:bg-neutral-100 transition-colors"
          >
            {isId ? 'Kembali ke Beranda' : 'Back to Home'}
          </Link>
        </div>
        {digest && (
          <p className="mt-5 font-mono text-[11px] text-neutral-500">Error ID: {digest}</p>
        )}
      </div>
    </main>
  );
}
