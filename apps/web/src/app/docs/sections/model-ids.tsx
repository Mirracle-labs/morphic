'use client';

import { formatContext } from '@/lib/utils';
import Link from 'next/link';
import { ArrowRight } from 'lucide-react';
import { type DocsCtx } from '../docs-parts';

export function ModelIdsSection({ ctx }: { ctx: DocsCtx }) {
  const { isId, models } = ctx;
  return (
    <section id="model-ids" className="scroll-mt-32 sm:scroll-mt-36 space-y-4">
            <h2 className="text-xl sm:text-2xl font-heading font-bold text-neutral-950 pb-2 border-b border-neutral-100">
              {isId ? 'Model ID Resmi & Karakteristik' : 'Official Model IDs'}
            </h2>

            <div className="border border-neutral-200 rounded-xl overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs sm:text-sm">
                  <thead className="bg-neutral-50 border-b border-neutral-200 text-neutral-500 font-semibold">
                    <tr>
                      <th className="p-3 sm:p-3.5">Model ID</th>
                      <th className="p-3 sm:p-3.5">{isId ? 'Nama' : 'Name'}</th>
                      <th className="p-3 sm:p-3.5">{isId ? 'Pembuat' : 'Maker'}</th>
                      <th className="p-3 sm:p-3.5">Context</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-neutral-100 text-neutral-700">
                    {models.length === 0 ? (
                      <tr>
                        <td colSpan={4} className="p-3 sm:p-3.5 text-neutral-600">
                          {isId ? 'Daftar model sedang tidak bisa dimuat. Cek halaman katalog model.' : 'The model list could not be loaded. See the models catalog.'}
                        </td>
                      </tr>
                    ) : (
                      models.map((m) => (
                        <tr key={m.id}>
                          <td className="p-3 sm:p-3.5 font-mono font-bold text-neutral-950">{m.id}</td>
                          <td className="p-3 sm:p-3.5">{m.name}</td>
                          <td className="p-3 sm:p-3.5">{m.maker === 'Other' ? '—' : m.maker}</td>
                          <td className="p-3 sm:p-3.5 font-mono">{m.contextLength ? formatContext(m.contextLength) : '—'}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
              <div className="p-3 bg-neutral-50 border-t border-neutral-200 flex items-center justify-between text-xs">
                <span className="text-neutral-500">
                  {isId ? 'Ingin mengecek seluruh tarif per 1M token?' : 'Explore all rates and experimental models'}
                </span>
                <Link
                  href="/models"
                  className="font-bold text-neutral-950 hover:underline flex items-center gap-1"
                >
                  <span>{isId ? 'Lihat Katalog Model' : 'View Models'}</span>
                  <ArrowRight className="h-3 w-3" />
                </Link>
              </div>
            </div>
          </section>
  );
}
