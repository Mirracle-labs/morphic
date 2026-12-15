'use client';

import { useState, useTransition } from 'react';
import {
  saveProvider,
  deleteProvider,
  getProviderDeletePreview,
  toggleProviderStatus,
  fetchProviderCatalog,
  removeProviderKey,
} from '@/lib/admin-actions';
import type { ProviderDeletePreview, ProviderModelAction } from '@morphic/db/catalog-delete';
import type { CatalogResult } from '@/lib/provider-catalog';
import { CatalogTable } from './provider-catalog';
import { useTranslation } from '@/lib/i18n';
import { GATEWAY_PROVIDERS } from '@/lib/gateway-providers';
import { indexText, useTableSearch } from '@/lib/table-search';
import {
  Activity,
  Server,
  Plus,
  Edit3,
  Trash2,
  X,
  Check,
  Power,
  Sparkles,
  ShieldCheck,
  AlertTriangle,
  Loader2,
  Search,
} from 'lucide-react';

export interface ProviderRow {
  id: string;
  name: string;
  baseUrl: string;
  hasEncryptedCredential: boolean;
  /** Stored keys, masked, in stored order, with the id used to remove one. */
  keyHints: { id: string; hint: string }[];
  credentialReference: string | null;
  status: 'active' | 'disabled';
}

export interface ProviderStat {
  providerName: string;
  totalRequests: number;
  errorRequests: number;
}

interface ProvidersClientProps {
  initialProviders: ProviderRow[];
  stats: ProviderStat[];
}

const POPULAR_PRESETS = GATEWAY_PROVIDERS.map((p) => ({ name: p.key, label: p.label, baseUrl: p.baseUrl }));

export function ProvidersClient({ initialProviders, stats }: ProvidersClientProps) {
  const { t } = useTranslation();

  // Modal states: 'add' | 'edit' | 'delete' | null
  const [modalMode, setModalMode] = useState<'add' | 'edit' | 'delete' | null>(null);
  const [selectedProvider, setSelectedProvider] = useState<ProviderRow | null>(null);

  // Form states
  const [formData, setFormData] = useState<{
    id: string;
    name: string;
    baseUrl: string;
    credential: string;
    status: 'active' | 'disabled';
  }>({
    id: '',
    name: '',
    baseUrl: '',
    credential: '',
    status: 'active',
  });

  const [isPending, startTransition] = useTransition();
  const search = useTableSearch(initialProviders, (p) =>
    indexText(
      p.name,
      p.baseUrl,
      p.status,
      p.hasEncryptedCredential ? 'terenkripsi encrypted key' : p.credentialReference ? `env ${p.credentialReference}` : 'nokey',
    ),
  );
  const [preview, setPreview] = useState<CatalogResult | null>(null);
  const [previewing, setPreviewing] = useState(false);

  const [deletePreview, setDeletePreview] = useState<ProviderDeletePreview | null>(null);
  const [deletePreviewLoading, setDeletePreviewLoading] = useState(false);
  const [deletePreviewError, setDeletePreviewError] = useState<string | null>(null);
  const [modelChoices, setModelChoices] = useState<Record<string, ProviderModelAction>>({});

  const handlePreview = async () => {
    setPreviewing(true);
    setPreview(
      await fetchProviderCatalog({
        providerId: formData.id || undefined,
        baseUrl: formData.baseUrl,
        // The preview checks the first new key; with none typed it uses the stored one.
        credential: formData.credential.split('\n').map((k) => k.trim()).find(Boolean) ?? '',
      }),
    );
    setPreviewing(false);
  };
  const [toastMessage, setToastMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const statsMap = new Map(
    stats
      .filter((s) => Boolean(s.providerName))
      .map((s) => [s.providerName, s])
  );

  // Open "Tambah Provider" Modal
  const handleOpenAdd = () => {
    setSelectedProvider(null);
    setFormData({
      id: '',
      name: '',
      baseUrl: '',
      credential: '',
      status: 'active',
    });
    setToastMessage(null);
    setModalMode('add');
  };

  // Open "Edit Provider" Modal
  const handleOpenEdit = (provider: ProviderRow) => {
    setSelectedProvider(provider);
    setFormData({
      id: provider.id,
      name: provider.name,
      baseUrl: provider.baseUrl,
      credential: '',
      status: provider.status,
    });
    setToastMessage(null);
    setModalMode('edit');
  };

  const initModelChoices = (pv: ProviderDeletePreview): Record<string, ProviderModelAction> => {
    const next: Record<string, ProviderModelAction> = {};
    for (const pm of pv.primaryModels) {
      if (pm.alternatives.length > 0) {
        next[pm.model.id] = {
          action: 'reassign',
          targetProviderId: pm.alternatives[0]!.providerId,
        };
      } else {
        next[pm.model.id] = {
          action: 'delete',
          deactivatePackages: false,
          deactivateRedeemCodes: false,
        };
      }
    }
    return next;
  };

  // Open "Delete Provider" Modal
  const handleOpenDelete = (provider: ProviderRow) => {
    setSelectedProvider(provider);
    setToastMessage(null);
    setDeletePreview(null);
    setDeletePreviewError(null);
    setModelChoices({});
    setDeletePreviewLoading(true);
    setModalMode('delete');
    void getProviderDeletePreview(provider.id)
      .then((res) => {
        if (res.ok) {
          setDeletePreview(res.preview);
          setModelChoices(initModelChoices(res.preview));
        } else {
          setDeletePreviewError(res.message);
        }
      })
      .catch((err: unknown) => {
        setDeletePreviewError(err instanceof Error ? err.message : t.admin.providers.previewErrorFallback);
      })
      .finally(() => {
        setDeletePreviewLoading(false);
      });
  };

  const closeModal = () => {
    setModalMode(null);
    setPreview(null);
    setSelectedProvider(null);
    setDeletePreview(null);
    setDeletePreviewError(null);
    setModelChoices({});
  };

  const handleSelectPreset = (preset: (typeof POPULAR_PRESETS)[0]) => {
    setFormData((prev) => ({
      ...prev,
      name: preset.name,
      baseUrl: preset.baseUrl,
    }));
  };

  // Submit Add or Edit
  const handleSubmitForm = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();

    const fd = new FormData();
    if (formData.id) fd.set('id', formData.id);
    fd.set('name', formData.name);
    fd.set('baseUrl', formData.baseUrl);
    if (formData.credential) fd.set('credential', formData.credential);
    fd.set('status', formData.status);

    startTransition(async () => {
      try {
        await saveProvider(fd);
        setToastMessage({
          type: 'success',
          text: modalMode === 'edit'
            ? `Provider "${formData.name}" berhasil diperbarui!`
            : `Provider "${formData.name}" berhasil ditambahkan!`,
        });
        closeModal();
      } catch (err: any) {
        setToastMessage({
          type: 'error',
          text: err?.message || 'Gagal menyimpan provider.',
        });
      }
    });
  };

  const handleRemoveKey = (provider: ProviderRow, key: { id: string; hint: string }) => {
    startTransition(async () => {
      try {
        const fd = new FormData();
        fd.set('id', provider.id);
        fd.set('keyId', key.id);
        await removeProviderKey(fd);
        const keyHints = provider.keyHints.filter((k) => k.id !== key.id);
        setSelectedProvider({ ...provider, keyHints, hasEncryptedCredential: keyHints.length > 0 });
        setToastMessage({ type: 'success', text: `Key ${key.hint} dihapus.` });
      } catch (err: any) {
        setToastMessage({ type: 'error', text: err?.message || 'Gagal menghapus key.' });
      }
    });
  };

  const canConfirmProviderDelete = (() => {
    if (!deletePreview || deletePreviewLoading || isPending) return false;
    for (const pm of deletePreview.primaryModels) {
      const choice = modelChoices[pm.model.id];
      if (!choice) return false;
      if (choice.action === 'reassign') {
        if (!pm.alternatives.some((a) => a.providerId === choice.targetProviderId)) return false;
      } else {
        if (!pm.deletePreview.canDelete) return false;
        if (pm.deletePreview.activePackages.length > 0 && !choice.deactivatePackages) return false;
        if (pm.deletePreview.activeRedeemCodes.length > 0 && !choice.deactivateRedeemCodes) return false;
      }
    }
    return true;
  })();

  // Confirm Delete
  const handleConfirmDelete = () => {
    if (!selectedProvider) return;

    startTransition(async () => {
      try {
        const fd = new FormData();
        fd.set('id', selectedProvider.id);
        fd.set('modelActions', JSON.stringify(modelChoices));
        const res = await deleteProvider(fd);
        if (res.deleted) {
          setToastMessage({ type: 'success', text: res.message });
          closeModal();
        } else {
          if (res.preview) {
            setDeletePreview(res.preview);
          }
          setDeletePreviewError(res.message);
        }
      } catch (err: unknown) {
        setDeletePreviewError(err instanceof Error ? err.message : t.admin.providers.deleteErrorFallback);
      }
    });
  };

  // Toggle active/disabled
  const handleToggle = (provider: ProviderRow) => {
    startTransition(async () => {
      try {
        const fd = new FormData();
        fd.set('id', provider.id);
        await toggleProviderStatus(fd);
        setToastMessage({
          type: 'success',
          text: `Status ${provider.name} diubah menjadi ${provider.status === 'active' ? 'Disabled' : 'Active'}.`,
        });
      } catch (err: any) {
        setToastMessage({
          type: 'error',
          text: err?.message || 'Gagal mengubah status provider.',
        });
      }
    });
  };

  return (
    <div className="space-y-6">
      {/* Toast Feedback */}
      {toastMessage && (
        <div
          className={`px-4 py-3 rounded-2xl text-xs flex items-center justify-between shadow-xs animate-in fade-in duration-200 ${
            toastMessage.type === 'success'
              ? 'bg-emerald-50 text-emerald-900 border border-emerald-200'
              : 'bg-red-50 text-red-900 border border-red-200'
          }`}
        >
          <div className="flex items-center gap-2">
            {toastMessage.type === 'success' ? (
              <Check className="w-4 h-4 text-emerald-600 shrink-0" />
            ) : (
              <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
            )}
            <span className="font-medium">{toastMessage.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setToastMessage(null)}
            className="p-1 rounded-lg hover:bg-black/5 text-neutral-500 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Action Bar (Top Button) */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 bg-white p-4 rounded-2xl border border-neutral-200/90 shadow-xs">
        <div className="flex items-center gap-2.5">
          <div className="w-9 h-9 rounded-xl bg-neutral-100 flex items-center justify-center text-neutral-800 shrink-0">
            <Server className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-sm font-bold font-heading text-neutral-950">
              Manajemen Upstream Provider
            </h2>
            <p className="text-xs text-neutral-500">
              Total {initialProviders.length} gateway provider terdaftar di Morphic.
            </p>
          </div>
        </div>

        {/* PENCET TAMBAH PROVIDER BUTTON */}
        <button
          type="button"
          onClick={handleOpenAdd}
          className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-neutral-950 hover:bg-neutral-800 text-white text-xs font-bold transition shadow-xs cursor-pointer shrink-0"
        >
          <Plus className="w-4 h-4" />
          <span>+ Tambah Provider</span>
        </button>
      </div>

      {/* 5-Min Live Health Card */}
      <div className="bg-white p-6 rounded-2xl border border-neutral-200/90 shadow-xs">
        <div className="text-xs font-mono uppercase tracking-wider text-neutral-500 mb-4 flex items-center justify-between pb-3 border-b border-neutral-100">
          <span className="flex items-center gap-2 font-bold text-neutral-900">
            <Activity className="w-4 h-4 text-neutral-700" />
            {t.admin.providers.monitorTitle}
          </span>
          <span className="text-[11px] text-neutral-500 normal-case font-sans">
            {t.admin.providers.autoAlertThreshold}
          </span>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3">
          {initialProviders.map((p) => {
            const stat = statsMap.get(p.name);
            const total = stat?.totalRequests ?? 0;
            const errors = stat?.errorRequests ?? 0;
            const rate = total > 0 ? (errors / total) * 100 : 0;
            const isAlerting = total >= 5 && rate >= 50;
            const isDegraded = total >= 5 && rate >= 20;

            return (
              <div
                key={p.id}
                className="p-4 rounded-xl border border-neutral-200/90 bg-neutral-50/40 flex flex-col justify-between gap-3"
              >
                <div className="flex items-center justify-between">
                  <span className="font-bold text-xs text-neutral-950 font-heading">{p.name}</span>
                  {isAlerting ? (
                    <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-bold text-red-600">
                      <span className="w-1.5 h-1.5 rounded-full bg-red-500 shrink-0" aria-hidden="true" />
                      {t.admin.status.tripped}
                    </span>
                  ) : isDegraded ? (
                    <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-bold text-amber-700">
                      <span className="w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0" aria-hidden="true" />
                      {t.admin.status.degraded}
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-medium text-neutral-700">
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" aria-hidden="true" />
                      {t.admin.status.healthy}
                    </span>
                  )}
                </div>
                <div className="text-xs text-neutral-600 font-mono">
                  Error Rate:{' '}
                  <span className={`font-bold ${isAlerting ? 'text-red-600' : 'text-neutral-950'}`}>
                    {rate.toFixed(1)}%
                  </span>{' '}
                  <span className="text-[11px] text-neutral-500">
                    ({errors}/{total} reqs in 5m)
                  </span>
                </div>
              </div>
            );
          })}
          {initialProviders.length === 0 && (
            <div className="col-span-full py-4 text-center text-xs text-neutral-500 font-mono">
              Belum ada provider yang terdaftar.
            </div>
          )}
        </div>
      </div>

      <div className="flex flex-col sm:flex-row sm:items-center gap-2">
        <label className="relative flex-1">
          <span className="sr-only">Cari provider</span>
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-neutral-400" aria-hidden="true" />
          <input
            type="search"
            value={search.query}
            onChange={(e) => search.setQuery(e.target.value)}
            placeholder="Cari provider, URL, status… misal: chutes, disabled, nokey"
            className="w-full pl-9 pr-3 py-2.5 text-xs rounded-xl border border-neutral-200 bg-white font-mono text-neutral-900 placeholder:text-neutral-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950"
          />
        </label>
        <span className="text-[11px] font-mono text-neutral-500 shrink-0" aria-live="polite">
          {search.filtered.length} / {initialProviders.length} provider
        </span>
      </div>

      {/* Providers Table Card */}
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

      {/* ─────────────────────────────────────────────────────────────
          MODAL: TAMBAH / EDIT PROVIDER
         ───────────────────────────────────────────────────────────── */}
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

      {/* ─────────────────────────────────────────────────────────────
          MODAL: KONFIRMASI HAPUS PROVIDER (DENGAN PRATINJAU DAMPAK)
         ───────────────────────────────────────────────────────────── */}
      {modalMode === 'delete' && selectedProvider && (
        <div
          onClick={(e) => {
            if (e.target === e.currentTarget && !isPending) closeModal();
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs animate-in fade-in duration-150"
        >
          <div
            role="dialog"
            aria-modal="true"
            className="w-full max-w-2xl max-h-[85vh] overflow-y-auto rounded-3xl bg-white p-6 shadow-2xl border border-neutral-200 space-y-4 animate-in zoom-in-95 duration-150"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-2xl bg-red-50 border border-red-200 flex items-center justify-center shrink-0">
                  <AlertTriangle className="h-5 w-5 text-red-600" />
                </div>
                <div>
                  <h4 className="text-base font-bold text-neutral-950 font-heading">
                    {t.admin.providers.deleteProviderTitle}: {selectedProvider.name}
                  </h4>
                  <p className="text-xs text-neutral-500 font-mono">{selectedProvider.baseUrl}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={closeModal}
                disabled={isPending}
                className="p-1.5 rounded-lg text-neutral-400 hover:text-neutral-900 hover:bg-neutral-100 cursor-pointer disabled:opacity-50"
                aria-label={t.admin.providers.cancelBtn}
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {deletePreviewLoading ? (
              <div className="py-8 flex items-center justify-center gap-2 text-xs text-neutral-500 font-mono">
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>{t.admin.providers.loadingPreview}</span>
              </div>
            ) : (
              <>
                {deletePreviewError && (
                  <div className="p-3 rounded-2xl bg-red-50 border border-red-200 text-xs text-red-900">
                    {deletePreviewError}
                  </div>
                )}

                {deletePreview && (
                  <div className="space-y-4">
                    <dl className="grid grid-cols-3 gap-2.5 text-xs">
                      <div className="p-3 rounded-2xl bg-neutral-50 border border-neutral-200/80">
                        <dt className="text-[11px] text-neutral-500">{t.admin.providers.poolEntriesRemoved}</dt>
                        <dd className="font-mono font-bold text-neutral-950 mt-0.5 tabular-nums">
                          {deletePreview.poolEntryCount}
                        </dd>
                      </div>
                      <div className="p-3 rounded-2xl bg-neutral-50 border border-neutral-200/80">
                        <dt className="text-[11px] text-neutral-500">{t.admin.providers.primaryModelsTitle}</dt>
                        <dd className="font-mono font-bold text-neutral-950 mt-0.5 tabular-nums">
                          {deletePreview.primaryModels.length}
                        </dd>
                      </div>
                      <div className="p-3 rounded-2xl bg-neutral-50 border border-neutral-200/80">
                        <dt className="text-[11px] text-neutral-500">{t.admin.providers.fallbackCleared}</dt>
                        <dd className="font-mono font-bold text-neutral-950 mt-0.5 tabular-nums">
                          {deletePreview.fallbackModelCount}
                        </dd>
                      </div>
                    </dl>

                    {deletePreview.primaryModels.length === 0 ? (
                      <p className="text-xs text-neutral-600 leading-relaxed p-3.5 rounded-2xl bg-neutral-50 border border-neutral-200/80">
                        {t.admin.providers.noPrimaryModels}
                      </p>
                    ) : (
                      <div className="space-y-3">
                        <div className="text-[11px] font-mono font-semibold uppercase tracking-wider text-neutral-500">
                          {t.admin.providers.primaryModelsTitle}
                        </div>
                        {deletePreview.primaryModels.map((pm) => {
                          const choice = modelChoices[pm.model.id];
                          const hasAlts = pm.alternatives.length > 0;
                          const isDelete = choice?.action === 'delete';
                          const dp = pm.deletePreview;

                          return (
                            <div
                              key={pm.model.id}
                              className="p-4 rounded-2xl border border-neutral-200 bg-neutral-50/60 space-y-3"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div>
                                  <div className="font-mono text-xs font-bold text-neutral-950">
                                    {pm.model.publicModelId}
                                  </div>
                                  <div className="text-[11px] text-neutral-500">{pm.model.displayName}</div>
                                </div>
                                <div className="flex items-center gap-1.5">
                                  {hasAlts && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setModelChoices((prev) => ({
                                          ...prev,
                                          [pm.model.id]: {
                                            action: 'reassign',
                                            targetProviderId:
                                              prev[pm.model.id]?.action === 'reassign'
                                                ? (prev[pm.model.id] as { action: 'reassign'; targetProviderId: string }).targetProviderId
                                                : pm.alternatives[0]!.providerId,
                                          },
                                        }))
                                      }
                                      className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition cursor-pointer ${
                                        !isDelete
                                          ? 'bg-neutral-950 text-white border-neutral-950'
                                          : 'bg-white text-neutral-700 border-neutral-200 hover:bg-neutral-100'
                                      }`}
                                    >
                                      {t.admin.providers.actionMove}
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setModelChoices((prev) => ({
                                        ...prev,
                                        [pm.model.id]: {
                                          action: 'delete',
                                          deactivatePackages: false,
                                          deactivateRedeemCodes: false,
                                        },
                                      }))
                                    }
                                    className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition cursor-pointer ${
                                      isDelete
                                        ? 'bg-red-600 text-white border-red-600'
                                        : 'bg-white text-red-700 border-red-200 hover:bg-red-50'
                                    }`}
                                  >
                                    {t.admin.providers.actionDeleteModel}
                                  </button>
                                </div>
                              </div>

                              {!hasAlts && (
                                <p className="text-[11px] text-neutral-500">
                                  {t.admin.providers.noPoolAlternatives}
                                </p>
                              )}

                              {!isDelete && hasAlts && choice?.action === 'reassign' && (
                                <label className="block space-y-1">
                                  <span className="text-[11px] font-medium text-neutral-600">
                                    {t.admin.providers.targetProviderLabel}
                                  </span>
                                  <select
                                    value={choice.targetProviderId}
                                    onChange={(e) =>
                                      setModelChoices((prev) => ({
                                        ...prev,
                                        [pm.model.id]: {
                                          action: 'reassign',
                                          targetProviderId: e.target.value,
                                        },
                                      }))
                                    }
                                    className="w-full px-3 py-2 text-xs rounded-xl border border-neutral-200 bg-white font-mono text-neutral-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950"
                                  >
                                    {pm.alternatives.map((alt) => (
                                      <option key={alt.poolEntryId} value={alt.providerId}>
                                        {alt.providerName} — {alt.providerModelId} (P{alt.priority})
                                      </option>
                                    ))}
                                  </select>
                                </label>
                              )}

                              {isDelete && (
                                <div className="space-y-2">
                                  {dp.replacementReferencers.length > 0 && (
                                    <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-200 text-[11px] text-amber-950">
                                      <span className="font-semibold">{t.admin.models.replacementWarningTitle}: </span>
                                      <span className="font-mono">
                                        {dp.replacementReferencers.map((r) => r.publicModelId).join(', ')}
                                      </span>
                                    </div>
                                  )}

                                  {!dp.canDelete ? (
                                    <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-[11px] text-red-900 space-y-1">
                                      <div className="font-bold">{t.admin.models.blockersTitle}</div>
                                      <ul className="list-disc list-inside space-y-0.5">
                                        {dp.blockers.activeEntitlements > 0 && (
                                          <li>
                                            <strong className="font-mono">{dp.blockers.activeEntitlements}</strong>{' '}
                                            {t.admin.models.blockerEntitlements}
                                          </li>
                                        )}
                                        {dp.blockers.activeReservations > 0 && (
                                          <li>
                                            <strong className="font-mono">{dp.blockers.activeReservations}</strong>{' '}
                                            {t.admin.models.blockerReservations}
                                          </li>
                                        )}
                                        {dp.blockers.openPayments > 0 && (
                                          <li>
                                            <strong className="font-mono">{dp.blockers.openPayments}</strong>{' '}
                                            {t.admin.models.blockerOpenPayments}
                                          </li>
                                        )}
                                        {dp.blockers.unredeemedGiftCards > 0 && (
                                          <li>
                                            <strong className="font-mono">{dp.blockers.unredeemedGiftCards}</strong>{' '}
                                            {t.admin.models.blockerGiftCards}
                                          </li>
                                        )}
                                      </ul>
                                    </div>
                                  ) : (
                                    (dp.activePackages.length > 0 || dp.activeRedeemCodes.length > 0) && (
                                      <div className="p-3 rounded-xl bg-amber-50/70 border border-amber-200 space-y-2 text-[11px] text-neutral-900">
                                        {dp.activePackages.length > 0 && (
                                          <label className="flex items-start gap-2 cursor-pointer">
                                            <input
                                              type="checkbox"
                                              checked={Boolean(choice.deactivatePackages)}
                                              onChange={(e) =>
                                                setModelChoices((prev) => ({
                                                  ...prev,
                                                  [pm.model.id]: {
                                                    action: 'delete',
                                                    deactivatePackages: e.target.checked,
                                                    deactivateRedeemCodes:
                                                      prev[pm.model.id]?.action === 'delete'
                                                        ? Boolean((prev[pm.model.id] as { deactivateRedeemCodes?: boolean }).deactivateRedeemCodes)
                                                        : false,
                                                  },
                                                }))
                                              }
                                              className="mt-0.5 rounded border-neutral-300"
                                            />
                                            <span>
                                              {t.admin.models.consentDeactivatePackages.replace(
                                                '{n}',
                                                String(dp.activePackages.length),
                                              )}{' '}
                                              <span className="font-mono text-neutral-600">
                                                ({dp.activePackages.map((p) => p.name).join(', ')})
                                              </span>
                                            </span>
                                          </label>
                                        )}
                                        {dp.activeRedeemCodes.length > 0 && (
                                          <label className="flex items-start gap-2 cursor-pointer">
                                            <input
                                              type="checkbox"
                                              checked={Boolean(choice.deactivateRedeemCodes)}
                                              onChange={(e) =>
                                                setModelChoices((prev) => ({
                                                  ...prev,
                                                  [pm.model.id]: {
                                                    action: 'delete',
                                                    deactivatePackages:
                                                      prev[pm.model.id]?.action === 'delete'
                                                        ? Boolean((prev[pm.model.id] as { deactivatePackages?: boolean }).deactivatePackages)
                                                        : false,
                                                    deactivateRedeemCodes: e.target.checked,
                                                  },
                                                }))
                                              }
                                              className="mt-0.5 rounded border-neutral-300"
                                            />
                                            <span>
                                              {t.admin.models.consentDeactivateCodes.replace(
                                                '{n}',
                                                String(dp.activeRedeemCodes.length),
                                              )}
                                            </span>
                                          </label>
                                        )}
                                      </div>
                                    )
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </>
            )}

            <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-neutral-100">
              <button
                type="button"
                onClick={closeModal}
                disabled={isPending}
                className="px-4 py-2 rounded-xl text-xs font-semibold text-neutral-700 hover:bg-neutral-100 transition cursor-pointer disabled:opacity-50"
              >
                {t.admin.providers.cancelBtn}
              </button>
              <button
                type="button"
                onClick={handleConfirmDelete}
                disabled={!canConfirmProviderDelete}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold transition shadow-xs cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                {isPending ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>{t.admin.providers.processingBtn}</span>
                  </>
                ) : (
                  <>
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>{t.admin.providers.deletePermanentBtn}</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
