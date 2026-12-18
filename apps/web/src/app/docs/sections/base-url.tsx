'use client';

import { Check, Copy, KeyRound } from 'lucide-react';
import Link from 'next/link';
import { BASE_URL, type DocsCtx } from '../docs-parts';

export function BaseUrlSection({ ctx }: { ctx: DocsCtx }) {
  const { copiedBaseUrl, copyBaseUrl, isId, session } = ctx;
  return (
    <section id="base-url" className="scroll-mt-32 sm:scroll-mt-36 space-y-4">
            <h2 className="text-xl sm:text-2xl font-heading font-bold text-neutral-950 pb-2 border-b border-neutral-100">
              {isId ? 'Basis URL & Otentikasi' : 'Base URL & Authentication'}
            </h2>

            <p className="text-sm text-neutral-600 leading-relaxed">
              {isId
                ? 'Semua request API diarahkan ke endpoint kanonikal Morphic dengan otentikasi Bearer Token. Kunci API Anda diautentikasi dengan proteksi Zero Data Retention (ZDR).'
                : 'All API requests route through Morphic’s canonical base endpoint using a Bearer token. Your API key is authenticated cryptographically with Zero Data Retention (ZDR).'}
            </p>

            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 rounded-xl bg-neutral-50 border border-neutral-200/90 text-xs">
              <div className="flex items-center gap-2.5 truncate font-mono">
                <span className="text-[10px] font-bold text-neutral-500 uppercase tracking-wider shrink-0">
                  CANONICAL BASE URL
                </span>
                <span className="text-neutral-950 font-bold select-all truncate">
                  {BASE_URL}
                </span>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={copyBaseUrl}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white border border-neutral-200 hover:bg-neutral-100 text-neutral-800 text-xs font-semibold transition cursor-pointer shadow-2xs"
                >
                  {copiedBaseUrl ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-emerald-600" />
                      <span className="text-emerald-700">{isId ? 'Tersalin' : 'Copied'}</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5 text-neutral-500" />
                      <span>{isId ? 'Salin URL' : 'Copy URL'}</span>
                    </>
                  )}
                </button>

                <Link
                  href={session ? '/dashboard/keys' : '/login'}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-neutral-950 hover:bg-neutral-800 text-white text-xs font-bold transition cursor-pointer shadow-2xs"
                >
                  <KeyRound className="h-3 w-3" />
                  <span>{session ? (isId ? 'Kunci API' : 'API Keys') : (isId ? 'Dapatkan Kunci' : 'Get Key')}</span>
                </Link>
              </div>
            </div>
          </section>
  );
}
