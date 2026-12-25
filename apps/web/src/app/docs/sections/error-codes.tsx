'use client';

import { HelpCircle } from 'lucide-react';
import { BASE_URL, type DocsCtx } from '../docs-parts';

export function ErrorCodesSection({ ctx }: { ctx: DocsCtx }) {
  const { isId } = ctx;
  return (
    <section id="error-codes" className="scroll-mt-32 sm:scroll-mt-36 space-y-4">
            <h2 className="text-xl sm:text-2xl font-heading font-bold text-neutral-950 pb-2 border-b border-neutral-100">
              {isId ? 'Kode Error HTTP & Pemecahan Masalah' : 'HTTP Error Codes & Troubleshooting'}
            </h2>

            <div className="border border-neutral-200 rounded-xl overflow-hidden">
              <table className="w-full text-left text-xs sm:text-sm">
                <thead className="bg-neutral-50 border-b border-neutral-200 text-neutral-500 font-semibold">
                  <tr>
                    <th className="p-3 sm:p-3.5">Status</th>
                    <th className="p-3 sm:p-3.5">Kode</th>
                    <th className="p-3 sm:p-3.5">Penyebab</th>
                    <th className="p-3 sm:p-3.5">Solusi</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-100 text-neutral-700">
                  <tr id="err-400" className="scroll-mt-36">
                    <td className="p-3 sm:p-3.5 font-mono font-bold text-neutral-800">
                      400 Bad Request
                    </td>
                    <td className="p-3 sm:p-3.5 font-mono text-neutral-900 font-semibold">
                      unsupported_capability
                    </td>
                    <td className="p-3 sm:p-3.5 text-xs text-neutral-600">
                      {isId
                        ? <>Request memakai <code className="font-mono bg-neutral-100 px-1 rounded">tools</code> atau input gambar, tapi tidak ada provider untuk model ini yang mendukungnya.</>
                        : <>The request uses <code className="font-mono bg-neutral-100 px-1 rounded">tools</code> or image input, but no provider for this model supports it.</>}
                    </td>
                    <td className="p-3 sm:p-3.5 text-xs text-neutral-950 font-medium">
                      {isId ? 'Pilih model dengan kapabilitas tools/vision di halaman Models, atau kirim tanpa tools/gambar.' : 'Pick a model with tools/vision support on the Models page, or send the request without tools/images.'}
                    </td>
                  </tr>
                  <tr id="err-401" className="scroll-mt-36">
                    <td className="p-3 sm:p-3.5 font-mono font-bold text-amber-800">
                      401 Unauthorized
                    </td>
                    <td className="p-3 sm:p-3.5 font-mono text-neutral-900 font-semibold">
                      INVALID_KEY_FORMAT
                    </td>
                    <td className="p-3 sm:p-3.5 text-xs text-neutral-600">
                      Header Authorization tidak ada, tidak berawalan <code className="font-mono bg-neutral-100 px-1 rounded">mp-</code>, atau key sudah dicabut.
                    </td>
                    <td className="p-3 sm:p-3.5 text-xs text-neutral-950 font-medium">
                      Periksa kunci di Dashboard API Keys atau generate key baru.
                    </td>
                  </tr>
                  <tr>
                    <td className="p-3 sm:p-3.5 font-mono font-bold text-rose-800">
                      402 Payment Required
                    </td>
                    <td className="p-3 sm:p-3.5 font-mono text-neutral-900 font-semibold">
                      INSUFFICIENT_CREDITS
                    </td>
                    <td className="p-3 sm:p-3.5 text-xs text-neutral-600">
                      Saldo kredit akun Anda habis (&le; 0).
                    </td>
                    <td className="p-3 sm:p-3.5 text-xs text-neutral-950 font-medium">
                      Top up saldo via QRIS instan di menu Billing.
                    </td>
                  </tr>
                  <tr id="err-429" className="scroll-mt-36">
                    <td className="p-3 sm:p-3.5 font-mono font-bold text-amber-800">
                      429 Too Many Requests
                    </td>
                    <td className="p-3 sm:p-3.5 font-mono text-neutral-900 font-semibold">
                      RATE_LIMIT_EXCEEDED
                    </td>
                    <td className="p-3 sm:p-3.5 text-xs text-neutral-600">
                      Batas request per menit (RPM) akun telah tercapai.
                    </td>
                    <td className="p-3 sm:p-3.5 text-xs text-neutral-950 font-medium">
                      Tambahkan exponential retry backoff pada client Anda.
                    </td>
                  </tr>
                  <tr id="err-503" className="scroll-mt-36">
                    <td className="p-3 sm:p-3.5 font-mono font-bold text-neutral-800">
                      503 Service Unavailable
                    </td>
                    <td className="p-3 sm:p-3.5 font-mono text-neutral-900 font-semibold">
                      UPSTREAM_TIMEOUT
                    </td>
                    <td className="p-3 sm:p-3.5 text-xs text-neutral-600">
                      Server provider upstream sedang overload atau antrean penuh.
                    </td>
                    <td className="p-3 sm:p-3.5 text-xs text-neutral-950 font-medium">
                      Gateway melakukan retry otomatis; jika berlanjut, alihkan sementara ke model alternatif.
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>

            {/* Trailing slash tip */}
            <div className="p-3.5 rounded-xl bg-amber-50/70 border border-amber-200/80 text-amber-900 flex items-start gap-2.5 text-xs">
              <HelpCircle className="h-4 w-4 text-amber-700 shrink-0 mt-0.5" />
              <p className="leading-relaxed">
                <strong className="font-semibold text-amber-950">Penting:</strong>{' '}
                {isId
                  ? `Jika Cursor menampilkan peringatan "Connection failed", pastikan tidak menambahkan garis miring di akhir URL: gunakan persis ${BASE_URL} (bukan .../v1/).`
                  : `If Cursor displays "Connection failed", ensure there is no trailing slash: use strictly ${BASE_URL} (not .../v1/).`}
              </p>
            </div>
          </section>
  );
}
