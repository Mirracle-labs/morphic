'use client';

import { CheckCircle2 } from 'lucide-react';
import { type DocsCtx } from '../docs-parts';

export function SecuritySection({ ctx }: { ctx: DocsCtx }) {
  const { isId } = ctx;
  return (
    <section id="security" className="scroll-mt-32 sm:scroll-mt-36 space-y-4">
            <h2 className="text-xl sm:text-2xl font-heading font-bold text-neutral-950 pb-2 border-b border-neutral-100">
              {isId ? 'Praktik Terbaik Keamanan' : 'Security Best Practices'}
            </h2>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div id="sec-env" className="scroll-mt-36 p-4 rounded-xl border border-neutral-200 space-y-1.5">
                <div className="flex items-center gap-2 font-bold text-xs text-neutral-950">
                  <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                  <span>{isId ? 'Gunakan Environment Variables' : 'Use Environment Variables'}</span>
                </div>
                <p className="text-xs text-neutral-600 leading-relaxed">
                  {isId
                    ? 'Jangan pernah commit API Key langsung di repositori publik. Simpan di .env.local dan pastikan terdaftar di .gitignore.'
                    : 'Never commit API keys into public repositories. Store them in .env.local and add it to your .gitignore.'}
                </p>
              </div>

              <div id="sec-keys" className="scroll-mt-36 p-4 rounded-xl border border-neutral-200 space-y-1.5">
                <div className="flex items-center gap-2 font-bold text-xs text-neutral-950">
                  <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                  <span>{isId ? 'Pisahkan Key Dev & Production' : 'Separate Dev & Production Keys'}</span>
                </div>
                <p className="text-xs text-neutral-600 leading-relaxed">
                  {isId
                    ? 'Buat key terpisah untuk laptop kerja harian dan server produksi agar dapat direvoke secara independen saat darurat.'
                    : 'Create dedicated keys for local workstations and production servers to enable isolated key revocation.'}
                </p>
              </div>
            </div>
          </section>
  );
}
