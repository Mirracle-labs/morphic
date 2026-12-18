'use client';

import { Check, Edit3, Server, Trash2 } from 'lucide-react';
import type { ProvidersTableProps } from './provider-types';

export function ProvidersTable({ search, t, handleToggle, isPending, handleOpenEdit, handleOpenDelete, initialProviders }: ProvidersTableProps) {
  return (
    <div className={`bg-white rounded-2xl border border-neutral-200/90 shadow-xs overflow-hidden ${search.pending ? 'opacity-70' : ''}`}>
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-neutral-200/80 bg-neutral-50/50">
                <th className="text-left font-mono font-semibold uppercase tracking-wider text-neutral-500 py-3.5 px-4">
                  {t.admin.providers.thName}
                </th>
                <th className="text-left font-mono font-semibold uppercase tracking-wider text-neutral-500 py-3.5 px-3">
                  {t.admin.providers.thBaseUrl}
                </th>
                <th className="text-left font-mono font-semibold uppercase tracking-wider text-neutral-500 py-3.5 px-3">
                  {t.admin.providers.thCredential}
                </th>
                <th className="text-left font-mono font-semibold uppercase tracking-wider text-neutral-500 py-3.5 px-4">
                  {t.admin.providers.thStatus}
                </th>
                <th className="text-right font-mono font-semibold uppercase tracking-wider text-neutral-500 py-3.5 px-4">
                  Aksi Admin
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100">
              {search.filtered.map((p) => (
                <tr key={p.id} className="hover:bg-neutral-50/60 transition-colors">
                  <td className="py-3 px-4 font-semibold text-neutral-950">
                    <div className="flex items-center gap-2">
                      <div className="w-6 h-6 rounded-md bg-neutral-100 flex items-center justify-center text-neutral-600 shrink-0">
                        <Server className="w-3.5 h-3.5" />
                      </div>
                      <span className="font-heading font-bold text-neutral-900">{p.name}</span>
                    </div>
                  </td>
                  <td className="py-3 px-3 font-mono text-neutral-600 text-xs">
                    <span className="truncate max-w-xs block select-all">{p.baseUrl}</span>
                  </td>
                  <td className="py-3 px-3 font-mono text-xs text-neutral-500">
                    {p.hasEncryptedCredential ? (
                      <span className="inline-flex items-center gap-1 text-emerald-700 font-semibold bg-emerald-50 px-2 py-0.5 rounded-md border border-emerald-200/60">
                        <Check className="w-3 h-3" />
                        <span>{p.keyHints.length} key terenkripsi</span>
                      </span>
                    ) : (
                      p.credentialReference ?? '—'
                    )}
                  </td>
                  <td className="py-3 px-4 whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => handleToggle(p)}
                      disabled={isPending}
                      title="Klik untuk mengubah status"
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full font-mono text-[11px] font-semibold border transition cursor-pointer ${
                        p.status === 'active'
                          ? 'bg-emerald-50 text-emerald-800 border-emerald-200 hover:bg-emerald-100'
                          : 'bg-neutral-100 text-neutral-600 border-neutral-200 hover:bg-neutral-200'
                      }`}
                    >
                      <span
                        className={`w-1.5 h-1.5 rounded-full ${
                          p.status === 'active' ? 'bg-emerald-500' : 'bg-neutral-400'
                        }`}
                      />
                      <span>{p.status === 'active' ? 'Aktif' : 'Nonaktif'}</span>
                    </button>
                  </td>
                  <td className="py-3 px-4 text-right whitespace-nowrap">
                    <div className="flex items-center justify-end gap-2">
                      {/* PENCET EDIT PROVIDER BUTTON */}
                      <button
                        type="button"
                        onClick={() => handleOpenEdit(p)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-neutral-200 bg-white hover:bg-neutral-100 text-neutral-800 text-xs font-semibold transition cursor-pointer shadow-2xs"
                      >
                        <Edit3 className="w-3.5 h-3.5 text-neutral-600" />
                        <span>Edit</span>
                      </button>

                      {/* PENCET DELETE PROVIDER BUTTON */}
                      <button
                        type="button"
                        onClick={() => handleOpenDelete(p)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-red-200 bg-red-50/50 hover:bg-red-100 text-red-700 text-xs font-semibold transition cursor-pointer shadow-2xs"
                      >
                        <Trash2 className="w-3.5 h-3.5 text-red-600" />
                        <span>Hapus</span>
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
              {initialProviders.length > 0 && search.filtered.length === 0 && search.query.trim() && (
                <tr>
                  <td colSpan={5} className="py-10 text-center text-xs text-neutral-500 font-mono">
                    Tidak ada provider yang cocok dengan &quot;{search.query.trim()}&quot;.
                  </td>
                </tr>
              )}
              {initialProviders.length === 0 && (
                <tr>
                  <td colSpan={5} className="py-10 text-center text-xs text-neutral-500 font-mono">
                    Belum ada provider terdaftar. Klik tombol &quot;+ Tambah Provider&quot; di atas untuk menambahkan.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
  );
}
