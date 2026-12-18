'use client';

import { type DocsCtx } from '../docs-parts';

export function OverviewSection({ ctx }: { ctx: DocsCtx }) {
  const { isId, makerNames } = ctx;
  return (
    <section id="overview" className="scroll-mt-32 sm:scroll-mt-36 space-y-4">
            <h2 className="text-xl sm:text-2xl font-heading font-bold text-neutral-950 pb-2 border-b border-neutral-100">
              {isId ? 'Arsitektur & Kompatibilitas Wire-Protocol' : 'Gateway Architecture & Wire-Protocol'}
            </h2>

            <p className="text-sm text-neutral-600 leading-relaxed">
              {isId
                ? `Morphic beroperasi sebagai drop-in reverse proxy resmi untuk ekosistem OpenAI. Seluruh request client dialirkan secara transparan ke provider model upstream${makerNames.length ? ` (${makerNames.join(', ')})` : ''} dengan mempertahankan format wire-protocol OpenAI.`
                : `Morphic operates as a transparent drop-in reverse proxy for the OpenAI ecosystem. All client requests are streamed directly to upstream providers${makerNames.length ? ` (${makerNames.join(', ')})` : ''} maintaining exact OpenAI wire specifications.`}
            </p>

            <ul className="space-y-2 text-xs sm:text-sm text-neutral-700 pt-1">
              <li id="overview-wire" className="scroll-mt-36 flex items-start gap-2">
                <span className="font-mono text-neutral-500 font-bold">&bull;</span>
                <div>
                  <strong className="text-neutral-950">100% Drop-in Compatibility:</strong> Mendukung rute <code className="font-mono bg-neutral-100 px-1 py-0.5 rounded text-neutral-900">/v1/chat/completions</code> dan <code className="font-mono bg-neutral-100 px-1 py-0.5 rounded text-neutral-900">/v1/models</code> tanpa perubahan kode aplikasi Anda.
                </div>
              </li>
              <li id="overview-sse" className="scroll-mt-36 flex items-start gap-2">
                <span className="font-mono text-neutral-500 font-bold">&bull;</span>
                <div>
                  <strong className="text-neutral-950">Low-Latency SSE Streaming:</strong> Mendukung Server-Sent Events real-time chunking (<code className="font-mono bg-neutral-100 px-1 py-0.5 rounded text-neutral-900">stream: true</code>) yang dioptimasi untuk Cursor Composer, Cline, dan interactive chat.
                </div>
              </li>
              <li id="overview-zdr" className="scroll-mt-36 flex items-start gap-2">
                <span className="font-mono text-neutral-500 font-bold">&bull;</span>
                <div>
                  <strong className="text-neutral-950">Zero Data Retention (ZDR):</strong> Seluruh payload prompt, file context, dan completions dialirkan secara ephemeral tanpa pernah disimpan ke persistent disk atau database kami.
                </div>
              </li>
            </ul>
          </section>
  );
}
