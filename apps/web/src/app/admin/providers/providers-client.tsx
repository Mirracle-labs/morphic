'use client';

import { useState, useTransition } from 'react';
import { saveProvider, deleteProvider, getProviderDeletePreview, toggleProviderStatus, fetchProviderCatalog, removeProviderKey } from '@/lib/admin-actions/providers';
import type { ProviderDeletePreview, ProviderModelAction } from '@morphic/db/catalog-delete';
import type { CatalogResult } from '@/lib/provider-catalog';
import { useTranslation } from '@/lib/i18n';
import { indexText, useTableSearch } from '@/lib/table-search';
import { Activity, Server, Plus, X, Check, AlertTriangle, Search } from 'lucide-react';
import { POPULAR_PRESETS, ProviderRow, ProviderStat } from './provider-types';
import { ProviderFormModal } from './provider-form-modal';
import { ProviderDeleteModal } from './provider-delete-modal';
import { ProvidersTable } from './providers-table';

interface ProvidersClientProps {
  initialProviders: ProviderRow[];
  stats: ProviderStat[];
}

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
      <ProvidersTable search={search} t={t} handleToggle={handleToggle} isPending={isPending} handleOpenEdit={handleOpenEdit} handleOpenDelete={handleOpenDelete} initialProviders={initialProviders} />

      {/* ─────────────────────────────────────────────────────────────
          MODAL: TAMBAH / EDIT PROVIDER
         ───────────────────────────────────────────────────────────── */}
      {<ProviderFormModal modalMode={modalMode} isPending={isPending} closeModal={closeModal} preview={preview} formData={formData} handleSelectPreset={handleSelectPreset} handleSubmitForm={handleSubmitForm} setFormData={setFormData} selectedProvider={selectedProvider} handleRemoveKey={handleRemoveKey} handlePreview={handlePreview} previewing={previewing} />}

      {/* ─────────────────────────────────────────────────────────────
          MODAL: KONFIRMASI HAPUS PROVIDER (DENGAN PRATINJAU DAMPAK)
         ───────────────────────────────────────────────────────────── */}
      {<ProviderDeleteModal modalMode={modalMode} selectedProvider={selectedProvider} isPending={isPending} closeModal={closeModal} t={t} deletePreviewLoading={deletePreviewLoading} deletePreviewError={deletePreviewError} deletePreview={deletePreview} modelChoices={modelChoices} setModelChoices={setModelChoices} handleConfirmDelete={handleConfirmDelete} canConfirmProviderDelete={canConfirmProviderDelete} />}
    </div>
  );
}
