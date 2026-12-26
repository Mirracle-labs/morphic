import Link from 'next/link';
import { getServerTranslation } from '@/lib/i18n/server';

export const metadata = {
  title: 'Page Not Found · Morphic',
};

export default async function NotFound() {
  const { locale } = await getServerTranslation();
  const isId = locale === 'id';

  return (
    <main className="min-h-screen bg-[#fafafa] text-neutral-900 flex items-center justify-center px-4 py-16">
      <div className="max-w-md w-full rounded-3xl border border-neutral-200 bg-white p-8 sm:p-10 text-center shadow-xs">
        <p className="font-mono text-xs uppercase tracking-[0.2em] text-neutral-500 font-semibold">404</p>
        <h1 className="mt-3 font-heading text-2xl sm:text-3xl font-extrabold tracking-tight text-neutral-950">
          {isId ? 'Halaman tidak ditemukan' : 'Page not found'}
        </h1>
        <p className="mt-3 text-sm leading-relaxed text-neutral-600">
          {isId
            ? 'Halaman yang kamu cari tidak ada atau sudah dipindahkan.'
            : 'The page you are looking for does not exist or may have moved.'}
        </p>
        <div className="mt-7 flex flex-wrap items-center justify-center gap-2.5">
          <Link
            href="/"
            className="inline-flex items-center justify-center rounded-full bg-neutral-950 px-5 py-2.5 text-sm font-semibold text-white hover:bg-neutral-800 transition-colors"
          >
            {isId ? 'Beranda' : 'Home'}
          </Link>
          <Link
            href="/dashboard"
            className="inline-flex items-center justify-center rounded-full border border-neutral-300 bg-white px-5 py-2.5 text-sm font-semibold text-neutral-900 hover:bg-neutral-100 transition-colors"
          >
            Dashboard
          </Link>
          <Link
            href="/docs"
            className="inline-flex items-center justify-center rounded-full border border-neutral-300 bg-white px-5 py-2.5 text-sm font-semibold text-neutral-900 hover:bg-neutral-100 transition-colors"
          >
            {isId ? 'Dokumentasi' : 'Docs'}
          </Link>
        </div>
      </div>
    </main>
  );
}
