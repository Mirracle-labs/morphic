'use client';

import { Check, Edit3, Loader2, Plus, Search, ShieldCheck, Sparkles, Trash2, X } from 'lucide-react';
import { CatalogTable } from './provider-catalog';
import { POPULAR_PRESETS } from './provider-types';
import type { ProviderFormModalProps } from './provider-types';

export function ProviderFormModal({ modalMode, isPending, closeModal, preview, formData, handleSelectPreset, handleSubmitForm, setFormData, selectedProvider, handleRemoveKey, handlePreview, previewing }: ProviderFormModalProps) {
  return (
    <>
      {(modalMode === 'add' || modalMode === 'edit') && (
        <div
          onClick={(e) => {
            if (e.target === e.currentTarget && !isPending) closeModal();
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs animate-in fade-in duration-150"
        >
          <div
            role="dialog"
            aria-modal="true"
            className={`w-full ${preview?.ok ? 'max-w-3xl' : 'max-w-lg'} rounded-3xl bg-white p-6 shadow-2xl border border-neutral-200 space-y-4 animate-in zoom-in-95 duration-150 max-h-[90vh] overflow-y-auto`}
          >
            <div className="flex items-center justify-between pb-3 border-b border-neutral-100">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-xl bg-neutral-100 flex items-center justify-center text-neutral-800">
                  {modalMode === 'edit' ? <Edit3 className="w-4 h-4" /> : <Plus className="w-4 h-4" />}
                </div>
                <div>
                  <h3 className="text-base font-bold text-neutral-950 font-heading">
                    {modalMode === 'edit' ? `Edit Provider: ${formData.name}` : 'Tambah Upstream Provider'}
                  </h3>
                  <p className="text-xs text-neutral-500">
                    {modalMode === 'edit'
                      ? 'Perbarui konfigurasi gateway endpoint dan kredensial.'
                      : 'Hubungkan penyedia AI baru ke Morphic Gateway.'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={closeModal}
                disabled={isPending}
                className="p-1 rounded-xl text-neutral-400 hover:text-neutral-700 hover:bg-neutral-100 transition cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Quick Presets (only when adding new) */}
            {modalMode === 'add' && (
              <div className="p-3 rounded-2xl bg-neutral-50 border border-neutral-200/70 space-y-2">
                <div className="flex items-center gap-1.5 text-[11px] font-mono font-bold uppercase tracking-wider text-neutral-500">
                  <Sparkles className="w-3.5 h-3.5 text-neutral-700" />
                  <span>Preset Cepat (Klik untuk Isi Otomatis)</span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {POPULAR_PRESETS.map((p) => (
                    <button
                      key={p.name}
                      type="button"
                      onClick={() => handleSelectPreset(p)}
                      className={`px-2.5 py-1 text-xs font-semibold rounded-lg border transition-all cursor-pointer ${
                        formData.name === p.name
                          ? 'bg-neutral-950 text-white border-neutral-950 shadow-2xs'
                          : 'bg-white hover:bg-neutral-100 text-neutral-700 border-neutral-200'
                      }`}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Form */}
            <form onSubmit={handleSubmitForm} className="space-y-3.5">
              <div>
                <label className="block text-[11px] font-mono font-semibold uppercase tracking-wider text-neutral-600 mb-1">
                  Nama Provider <span className="text-red-500">*</span>
                </label>
                <input
                  name="name"
                  value={formData.name}
                  onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                  placeholder="misal: deepseek, groq, openai"
                  required
                  className="w-full px-3.5 py-2 text-xs rounded-xl border border-neutral-200 bg-neutral-50 text-neutral-950 placeholder:text-neutral-400 font-mono focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950"
                />
              </div>

              <div>
                <label className="block text-[11px] font-mono font-semibold uppercase tracking-wider text-neutral-600 mb-1">
                  Base URL Endpoint <span className="text-red-500">*</span>
                </label>
                <input
                  name="baseUrl"
                  value={formData.baseUrl}
                  onChange={(e) => setFormData({ ...formData, baseUrl: e.target.value })}
                  placeholder="https://api.provider.com/v1"
                  required
                  className="w-full px-3.5 py-2 text-xs rounded-xl border border-neutral-200 bg-neutral-50 text-neutral-950 placeholder:text-neutral-400 font-mono focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950"
                />
              </div>

              <div>
                {modalMode === 'edit' && selectedProvider && selectedProvider.keyHints.length > 0 && (
                  <div className="mb-3">
                    <p className="block text-[11px] font-mono font-semibold uppercase tracking-wider text-neutral-600 mb-1">
                      Key tersimpan ({selectedProvider.keyHints.length})
                    </p>
                    <ul className="divide-y divide-neutral-100 rounded-xl border border-neutral-200">
                      {selectedProvider.keyHints.map((key) => (
                        <li key={key.id || key.hint} className="flex items-center justify-between gap-2 px-3 py-1.5">
                          <span className="font-mono text-xs text-neutral-800">{key.hint}</span>
                          <button
                            type="button"
                            onClick={() => handleRemoveKey(selectedProvider, key)}
                            disabled={isPending || !key.id}
                            aria-label={`Hapus key ${key.hint}`}
                            className="inline-flex items-center gap-1 min-h-8 px-2 rounded-lg text-xs font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950"
                          >
                            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                            Hapus
                          </button>
                        </li>
                      ))}
                    </ul>
                    <p className="mt-1 text-[11px] text-neutral-500">
                      Request dibagi rata ke semua key. Kalau satu key gagal, gateway pindah ke key berikutnya.
                    </p>
                  </div>
                )}
                <label htmlFor="provider-credential" className="block text-[11px] font-mono font-semibold uppercase tracking-wider text-neutral-600 mb-1">
                  {modalMode === 'edit' ? 'Tambah API key' : 'API key'}
                </label>
                <textarea
                  id="provider-credential"
                  name="credential"
                  rows={3}
                  value={formData.credential}
                  onChange={(e) => setFormData({ ...formData, credential: e.target.value })}
                  placeholder={
                    modalMode === 'edit'
                      ? 'Satu key per baris. Kosongkan jika tidak menambah key.'
                      : 'Satu key per baris (misal: sk-...). Opsional jika proxy lokal.'
                  }
                  autoComplete="off"
                  spellCheck={false}
                  className="w-full px-3.5 py-2 text-xs rounded-xl border border-neutral-200 bg-neutral-50 text-neutral-950 placeholder:text-neutral-400 font-mono focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950"
                />
                <div className="flex items-center gap-1.5 text-[11px] text-neutral-500 mt-1.5 font-mono">
                  <ShieldCheck className="w-3.5 h-3.5 text-neutral-600 shrink-0" />
                  <span>Dienkripsi AES-256-GCM secara otomatis sebelum disimpan.</span>
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-mono font-semibold uppercase tracking-wider text-neutral-600 mb-1">
                  Status Gateway
                </label>
                <select
                  name="status"
                  value={formData.status}
                  onChange={(e) => setFormData({ ...formData, status: e.target.value as 'active' | 'disabled' })}
                  className="w-full px-3.5 py-2 text-xs rounded-xl border border-neutral-200 bg-neutral-50 text-neutral-950 font-mono focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950"
                >
                  <option value="active">Active (Rute Aktif)</option>
                  <option value="disabled">Disabled (Nonaktif)</option>
                </select>
              </div>

              <div className="space-y-3">
                <button
                  type="button"
                  onClick={handlePreview}
                  disabled={previewing || !formData.baseUrl}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-neutral-200 bg-white hover:bg-neutral-100 text-xs font-semibold disabled:opacity-50 cursor-pointer"
                >
                  {previewing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Search className="w-3.5 h-3.5" />}
                  <span>Cek model &amp; harga</span>
                </button>
                {preview && !preview.ok && (
                  <p className="text-[11px] font-mono text-amber-800 bg-amber-50 border border-amber-200 rounded-xl p-3 break-all">
                    {preview.error}
                  </p>
                )}
                {preview?.ok && (
                  <CatalogTable rows={preview.models.map((m) => ({ ...m, provider: formData.name }))} showProvider={false} />
                )}
              </div>

              <div className="flex items-center justify-end gap-2.5 pt-3 border-t border-neutral-100">
                <button
                  type="button"
                  onClick={closeModal}
                  disabled={isPending}
                  className="px-4 py-2 rounded-xl text-xs font-semibold text-neutral-700 hover:bg-neutral-100 transition cursor-pointer"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  disabled={isPending}
                  className="inline-flex items-center justify-center gap-1.5 px-5 py-2 rounded-xl bg-neutral-950 hover:bg-neutral-800 text-white text-xs font-bold transition shadow-xs cursor-pointer disabled:opacity-50"
                >
                  {isPending ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span>Menyimpan...</span>
                    </>
                  ) : modalMode === 'edit' ? (
                    <>
                      <Check className="w-3.5 h-3.5" />
                      <span>Simpan Perubahan</span>
                    </>
                  ) : (
                    <>
                      <Plus className="w-3.5 h-3.5" />
                      <span>Simpan Provider</span>
                    </>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
}
