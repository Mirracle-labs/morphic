'use client';

import { useState, useTransition } from 'react';
import {
  saveModel,
  deleteModel,
  deactivateModel,
  getModelDeletePreview,
} from '@/lib/admin-actions';
import type { ModelDeletePreview } from '@morphic/db/catalog-delete';
import { useTranslation } from '@/lib/i18n';
import { indexText, useTableSearch } from '@/lib/table-search';
import { AlertTriangle, Check, Edit3, Loader2, Power, Search, Trash2, X } from 'lucide-react';
import { Field, ToastBanner, poolOptionLabel, type ModelPoolOption } from './models-forms';

interface Provider { id: string; name: string; }
interface ModelRow {
  id: string;
  publicModelId: string;
  providerModelId: string;
  displayName: string;
  description: string | null;
  contextLength: number;
  capabilities: string[];
  inputCreditsPer1m: number;
  outputCreditsPer1m: number;
  cachedInputCreditsPer1m: number | null;
  providerCostInputPer1m: number | null;
  providerCostOutputPer1m: number | null;
  providerCostCachedInputPer1m: number | null;
  status: string;
  poolId: string | null;
  poolWeight: number;
  poolMaxShareBps: number | null;
  imageTokenAllowance: number | null;
  /** Some provider on its route has a key (see lib/model-readiness) */
  ready: boolean;
  providerName: string;
  providerId?: string;
}

/** Inline edit row that replaces the table row when editing */
function EditRow({ model, providers, pools, onSaved, onCancel }: {
  model: ModelRow;
  providers: Provider[];
  pools: ModelPoolOption[];
  onSaved: (message: string) => void;
  onCancel: () => void;
}) {
  const { t, locale } = useTranslation();
  const en = locale === 'en';
  const [isPending, startTransition] = useTransition();
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (isPending) return;
    const fd = new FormData(e.currentTarget);
    setErrorMsg(null);
    startTransition(async () => {
      try {
        const res = await saveModel(fd);
        if (res.ok) {
          onSaved(res.message);
        } else {
          setErrorMsg(res.message);
        }
      } catch {
        setErrorMsg('Gagal menghubungi server. Coba lagi atau periksa koneksi Anda. (kode: client_network)');
      }
    });
  };

  return (
    <tr className="bg-neutral-50 border-y-2 border-neutral-950">
      <td colSpan={8} className="px-5 py-5">
        <div className="flex items-center justify-between mb-3 pb-2 border-b border-neutral-200">
          <div className="text-xs font-bold font-mono text-neutral-950 uppercase tracking-wider">
            {t.admin.models.editTitle}: {model.displayName} ({model.publicModelId})
          </div>
          <button
            type="button"
            onClick={onCancel}
            disabled={isPending}
            className="p-1 rounded-lg text-neutral-500 hover:text-neutral-950 hover:bg-neutral-200 transition-colors cursor-pointer disabled:opacity-50"
            aria-label="Cancel editing"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        {errorMsg && (
          <ToastBanner toast={{ type: 'error', text: errorMsg }} onClose={() => setErrorMsg(null)} />
        )}
        <form
          onSubmit={handleSubmit}
          className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-x-4 gap-y-3"
        >
          {/* hidden id — triggers UPDATE in saveModel */}
          <input type="hidden" name="id" value={model.id} />

          <Field label="Provider" tip="Upstream provider serving this model.">
            <select
              name="providerId"
              aria-label="Provider"
              className="w-full px-3 py-2 text-xs rounded-xl border border-neutral-200 bg-white text-neutral-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950"
              required
              defaultValue={model.providerId ?? ''}
            >
              {providers.map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
          </Field>

          <Field label="Public Model ID" tip="ID that API clients send in requests (e.g. deepseek-v4).">
            <input
              name="publicModelId"
              aria-label="Public Model ID"
              className="w-full px-3 py-2 text-xs rounded-xl border border-neutral-200 bg-white text-neutral-900 font-mono focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950"
              defaultValue={model.publicModelId}
              required
            />
          </Field>

          <Field label="Provider Model ID" tip="Actual model ID forwarded to the upstream API (e.g. deepseek-chat).">
            <input
              name="providerModelId"
              aria-label="Provider Model ID"
              className="w-full px-3 py-2 text-xs rounded-xl border border-neutral-200 bg-white text-neutral-900 font-mono focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950"
              defaultValue={model.providerModelId}
              required
            />
          </Field>

          <Field label="Display Name" tip="Human-readable name shown in dashboard UI.">
            <input
              name="displayName"
              aria-label="Display Name"
              className="w-full px-3 py-2 text-xs rounded-xl border border-neutral-200 bg-white text-neutral-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950"
              defaultValue={model.displayName}
              required
            />
          </Field>

          <Field label="Description" tip="Short description shown on model cards." span="sm:col-span-2">
            <input
              name="description"
              aria-label="Description"
              className="w-full px-3 py-2 text-xs rounded-xl border border-neutral-200 bg-white text-neutral-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950"
              defaultValue={model.description ?? ''}
            />
          </Field>

          <Field label="Capabilities" tip="Comma-separated: coding, reasoning, chat, multimodal, vision. Images are sent only to models marked vision or multimodal." span="sm:col-span-2">
            <input
              name="capabilities"
              aria-label="Capabilities"
              className="w-full px-3 py-2 text-xs rounded-xl border border-neutral-200 bg-white text-neutral-900 font-mono focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950"
              defaultValue={model.capabilities.join(', ')}
            />
          </Field>

          <Field label="Context Length" tip="Max context window in tokens. ≥128K = Long Context badge.">
            <input
              name="contextLength"
              aria-label="Context Length"
              className="w-full px-3 py-2 text-xs rounded-xl border border-neutral-200 bg-white text-neutral-900 font-mono focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950"
              type="number"
              defaultValue={model.contextLength}
              min={1024}
              step={1}
              required
            />
          </Field>

          <Field
            label={en ? 'Pool' : 'Pool'}
            tip={
              en
                ? 'Model pool this model belongs to. Calls by its own ID still use the model price below.'
                : 'Pool model tempat model ini bergabung. Panggilan lewat ID model tetap memakai harga model di bawah.'
            }
          >
            <select
              name="poolId"
              aria-label={en ? 'Pool' : 'Pool'}
              className="w-full min-w-0 px-3 py-2 text-xs rounded-xl border border-neutral-200 bg-white text-neutral-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950"
              defaultValue={model.poolId ?? ''}
            >
              <option value="">{en ? 'No pool' : 'Tanpa pool'}</option>
              {pools.map((pool) => (
                <option key={pool.id} value={pool.id}>{poolOptionLabel(pool, en)}</option>
              ))}
            </select>
          </Field>

          <Field
            label={en ? 'Pool weight' : 'Bobot pool'}
            tip={
              en
                ? 'Weight 0: used only when the other models in the pool fail.'
                : 'Bobot 0: hanya dipakai saat model lain dalam pool gagal.'
            }
          >
            <input
              name="poolWeight"
              aria-label={en ? 'Pool weight' : 'Bobot pool'}
              className="w-full px-3 py-2 text-xs rounded-xl border border-neutral-200 bg-white text-neutral-900 font-mono focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950"
              type="number"
              defaultValue={model.poolWeight}
              min={0}
              step={1}
            />
          </Field>

          <Field
            label={en ? 'Max share (%)' : 'Batas pangsa (%)'}
            tip={
              en
                ? 'Maximum share of pool traffic this model may take, in percent. Leave empty for no cap.'
                : 'Porsi maksimum trafik pool untuk model ini dalam persen. Kosongkan bila tanpa batas.'
            }
          >
            <input
              name="poolMaxShareBps"
              aria-label={en ? 'Max share percent' : 'Persentase batas pangsa'}
              className="w-full px-3 py-2 text-xs rounded-xl border border-neutral-200 bg-white text-neutral-900 font-mono focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950"
              type="number"
              defaultValue={model.poolMaxShareBps != null ? model.poolMaxShareBps / 100 : ''}
              min={0}
              max={100}
              step={0.01}
            />
          </Field>

          <Field
            label={en ? 'Image token allowance' : 'Kuota token gambar'}
            tip={
              en
                ? 'Maximum image tokens charged per request through a pool. Leave empty so this model takes no images through a pool.'
                : 'Token gambar maksimum yang ditagih per request lewat pool. Kosongkan agar model ini tidak menerima gambar lewat pool.'
            }
          >
            <input
              name="imageTokenAllowance"
              aria-label={en ? 'Image token allowance' : 'Kuota token gambar'}
              className="w-full px-3 py-2 text-xs rounded-xl border border-neutral-200 bg-white text-neutral-900 font-mono focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950"
              type="number"
              defaultValue={model.imageTokenAllowance ?? ''}
              min={0}
              step={1}
            />
          </Field>

          <Field
            label="Input Credits / 1M"
            tip={
              en
                ? 'Credits charged per 1M input (prompt) tokens. Empty uses the sell price from the upstream input cost when that cost is set; otherwise required.'
                : 'Kredit yang ditagih per 1M token input (prompt). Kosong memakai harga jual dari biaya input upstream bila biaya itu diisi; bila tidak, wajib diisi.'
            }
          >
            <input
              name="inputCreditsPer1m"
              aria-label="Input Credits per 1M"
              className="w-full px-3 py-2 text-xs rounded-xl border border-neutral-200 bg-white text-neutral-900 font-mono focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950"
              type="number"
              defaultValue={model.inputCreditsPer1m}
              min={1}
            />
          </Field>

          <Field
            label="Output Credits / 1M"
            tip={
              en
                ? 'Credits charged per 1M output (completion) tokens. Empty uses the sell price from the upstream output cost when that cost is set; otherwise required.'
                : 'Kredit yang ditagih per 1M token output (completion). Kosong memakai harga jual dari biaya output upstream bila biaya itu diisi; bila tidak, wajib diisi.'
            }
          >
            <input
              name="outputCreditsPer1m"
              aria-label="Output Credits per 1M"
              className="w-full px-3 py-2 text-xs rounded-xl border border-neutral-200 bg-white text-neutral-900 font-mono focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950"
              type="number"
              defaultValue={model.outputCreditsPer1m}
              min={1}
            />
          </Field>

          <Field label="Upstream cost in / 1M" tip="What the provider charges us per 1M input tokens, in credits. Leave blank if unknown.">
            <input
              name="providerCostInputPer1m"
              aria-label="Upstream input cost in credits per 1M"
              className="w-full px-3 py-2 text-xs rounded-xl border border-neutral-200 bg-white text-neutral-900 font-mono focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950"
              type="number"
              defaultValue={model.providerCostInputPer1m ?? ''}
              min={0}
            />
          </Field>

          <Field label="Upstream cost out / 1M" tip="What the provider charges us per 1M output tokens, in credits. Used for negative-margin alerts.">
            <input
              name="providerCostOutputPer1m"
              aria-label="Upstream output cost in credits per 1M"
              className="w-full px-3 py-2 text-xs rounded-xl border border-neutral-200 bg-white text-neutral-900 font-mono focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950"
              type="number"
              defaultValue={model.providerCostOutputPer1m ?? ''}
              min={0}
            />
          </Field>

          <Field
            label={en ? 'Cached input credits / 1M' : 'Kredit input cache / 1M'}
            tip={
              en
                ? 'Credits charged per 1M cached input tokens. Leave empty to use the input price.'
                : 'Kredit yang ditagih per 1M token input cache. Kosongkan untuk memakai harga input.'
            }
          >
            <input
              name="cachedInputCreditsPer1m"
              aria-label={en ? 'Cached input credits per 1M' : 'Kredit input cache per 1M'}
              className="w-full px-3 py-2 text-xs rounded-xl border border-neutral-200 bg-white text-neutral-900 font-mono focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950"
              type="number"
              placeholder={en ? 'Same as input' : 'Sama dengan input'}
              defaultValue={model.cachedInputCreditsPer1m ?? ''}
              min={1}
              step={1}
            />
          </Field>

          <Field
            label={en ? 'Upstream cached input cost / 1M' : 'Biaya input cache upstream / 1M'}
            tip={
              en
                ? 'What the provider charges us per 1M cached input tokens, in credits. Leave blank to use the upstream input cost.'
                : 'Biaya provider per 1M token input cache, dalam kredit. Kosongkan untuk memakai biaya input upstream.'
            }
          >
            <input
              name="providerCostCachedInputPer1m"
              aria-label={en ? 'Upstream cached input cost in credits per 1M' : 'Biaya input cache upstream dalam kredit per 1M'}
              className="w-full px-3 py-2 text-xs rounded-xl border border-neutral-200 bg-white text-neutral-900 font-mono focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950"
              type="number"
              defaultValue={model.providerCostCachedInputPer1m ?? ''}
              min={0}
              step={1}
            />
          </Field>

          <Field label="Status" tip="active = available to users. inactive = hidden from API. deprecated = sunset.">
            <select
              name="status"
              aria-label="Status"
              className="w-full px-3 py-2 text-xs rounded-xl border border-neutral-200 bg-white text-neutral-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950"
              defaultValue={model.status}
            >
              <option value="active">active</option>
              <option value="inactive">inactive</option>
              <option value="deprecated">deprecated</option>
            </select>
          </Field>

          <div className="col-span-full flex items-center gap-2 pt-2">
            <button
              type="submit"
              disabled={isPending}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-xl bg-neutral-950 text-white hover:bg-neutral-800 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950 cursor-pointer shadow-xs disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {isPending ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>{t.admin.models.processingBtn}</span>
                </>
              ) : (
                <>
                  <Check className="w-3.5 h-3.5" />
                  <span>{t.admin.models.saveBtn}</span>
                </>
              )}
            </button>
            <button
              type="button"
              onClick={onCancel}
              disabled={isPending}
              className="px-4 py-2 text-xs font-semibold rounded-xl border border-neutral-200 bg-white text-neutral-700 hover:bg-neutral-100 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950 cursor-pointer shadow-2xs disabled:opacity-50"
            >
              {t.admin.models.cancelBtn}
            </button>
          </div>
        </form>
      </td>
    </tr>
  );
}

export function ModelsTable({ models, providers, pools, canWrite = true }: {
  models: (ModelRow & { providerId: string })[];
  providers: Provider[];
  pools: ModelPoolOption[];
  canWrite?: boolean;
}) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [selectedModelForDelete, setSelectedModelForDelete] = useState<(ModelRow & { providerId: string }) | null>(null);
  const [deletePreview, setDeletePreview] = useState<ModelDeletePreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [consentPackages, setConsentPackages] = useState(false);
  const [consentCodes, setConsentCodes] = useState(false);
  const [toastMessage, setToastMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [isPending, startTransition] = useTransition();
  const { t } = useTranslation();
  const search = useTableSearch(models, (m) =>
    indexText(
      m.publicModelId,
      m.providerModelId,
      m.displayName,
      m.providerName,
      m.status,
      m.status === 'active' ? (m.ready ? 'ready' : 'unready') : null,
      ...m.capabilities,
    ),
  );

  const openDeleteDialog = (m: ModelRow & { providerId: string }) => {
    setSelectedModelForDelete(m);
    setDeletePreview(null);
    setPreviewError(null);
    setConsentPackages(false);
    setConsentCodes(false);
    setPreviewLoading(true);
    void getModelDeletePreview(m.id)
      .then((res) => {
        if (res.ok) {
          setDeletePreview(res.preview);
        } else {
          setPreviewError(res.message);
        }
      })
      .catch((err: unknown) => {
        setPreviewError(err instanceof Error ? err.message : t.admin.models.previewErrorFallback);
      })
      .finally(() => {
        setPreviewLoading(false);
      });
  };

  const closeDeleteDialog = () => {
    setSelectedModelForDelete(null);
    setDeletePreview(null);
    setPreviewError(null);
    setConsentPackages(false);
    setConsentCodes(false);
  };

  const handleDeactivateModel = () => {
    if (!selectedModelForDelete) return;
    startTransition(async () => {
      try {
        const fd = new FormData();
        fd.set('id', selectedModelForDelete.id);
        const res = await deactivateModel(fd);
        setToastMessage({ type: res.ok ? 'success' : 'error', text: res.message });
        if (res.ok) closeDeleteDialog();
      } catch (err: unknown) {
        setToastMessage({
          type: 'error',
          text: err instanceof Error ? err.message : t.admin.models.deactivateErrorFallback,
        });
      }
    });
  };

  const handleDeleteModel = () => {
    if (!selectedModelForDelete) return;

    startTransition(async () => {
      try {
        const fd = new FormData();
        fd.set('id', selectedModelForDelete.id);
        if (consentPackages) fd.set('deactivatePackages', 'true');
        if (consentCodes) fd.set('deactivateRedeemCodes', 'true');
        const res = await deleteModel(fd);
        if (res.deleted) {
          setToastMessage({ type: 'success', text: res.message });
          closeDeleteDialog();
        } else {
          if (res.preview) setDeletePreview(res.preview);
          setPreviewError(res.message);
        }
      } catch (err: unknown) {
        setPreviewError(err instanceof Error ? err.message : t.admin.models.deleteErrorFallback);
      }
    });
  };

  const needsPackageConsent = (deletePreview?.activePackages.length ?? 0) > 0;
  const needsCodeConsent = (deletePreview?.activeRedeemCodes.length ?? 0) > 0;
  const consentsSatisfied =
    (!needsPackageConsent || consentPackages) && (!needsCodeConsent || consentCodes);
  const canConfirmDelete = Boolean(deletePreview?.canDelete && consentsSatisfied && !previewLoading && !isPending);

  return (
    <>
      {/* Toast Alert */}
      {toastMessage && (
        <ToastBanner toast={toastMessage} onClose={() => setToastMessage(null)} />
      )}

      <div className="flex flex-col sm:flex-row sm:items-center gap-2">
        <label className="relative flex-1">
          <span className="sr-only">Cari model</span>
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-neutral-400" aria-hidden="true" />
          <input
            type="search"
            value={search.query}
            onChange={(e) => search.setQuery(e.target.value)}
            placeholder="Cari model, provider, status… misal: kimi chutes, unready, k2.6"
            className="w-full pl-9 pr-3 py-2.5 text-xs rounded-xl border border-neutral-200 bg-white font-mono text-neutral-900 placeholder:text-neutral-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950"
          />
        </label>
        <span className="text-[11px] font-mono text-neutral-500 shrink-0" aria-live="polite">
          {search.filtered.length} / {models.length} model
        </span>
      </div>

      {/* Table Card */}
      <div className={`bg-white rounded-2xl border border-neutral-200/90 shadow-xs overflow-hidden ${search.pending ? 'opacity-70' : ''}`}>
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-neutral-200/80 bg-neutral-50/50">
                <th className="text-left font-mono font-semibold uppercase tracking-wider text-neutral-500 py-3 px-4">{t.admin.models.thPublicId}</th>
                <th className="text-left font-mono font-semibold uppercase tracking-wider text-neutral-500 py-3 px-3">{t.admin.models.thProviderId}</th>
                <th className="text-left font-mono font-semibold uppercase tracking-wider text-neutral-500 py-3 px-3">{t.admin.models.thProvider}</th>
                <th className="text-left font-mono font-semibold uppercase tracking-wider text-neutral-500 py-3 px-3">{t.admin.models.thContext}</th>
                <th className="text-left font-mono font-semibold uppercase tracking-wider text-neutral-500 py-3 px-3">{t.admin.models.thRates}</th>
                <th className="text-left font-mono font-semibold uppercase tracking-wider text-neutral-500 py-3 px-3">{t.admin.models.thCapabilities}</th>
                <th className="text-left font-mono font-semibold uppercase tracking-wider text-neutral-500 py-3 px-3">{t.admin.models.thStatus}</th>
                {canWrite && (
                  <th className="text-right font-mono font-semibold uppercase tracking-wider text-neutral-500 py-3 px-4">{t.admin.models.thAction}</th>
                )}
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100">
              {search.filtered.map((m) =>
                canWrite && editingId === m.id ? (
                  <EditRow
                    key={m.id}
                    model={m}
                    providers={providers}
                    pools={pools}
                    onSaved={(message) => {
                      setToastMessage({ type: 'success', text: message });
                      setEditingId(null);
                    }}
                    onCancel={() => setEditingId(null)}
                  />
                ) : (
                  <tr key={m.id} className="hover:bg-neutral-50/60 transition-colors">
                    <td className="py-3 px-4">
                      <div className="font-mono font-semibold text-neutral-950">{m.publicModelId}</div>
                      <div className="text-[11px] text-neutral-500">{m.displayName}</div>
                    </td>
                    <td className="py-3 px-3 font-mono text-neutral-600 text-xs">{m.providerModelId}</td>
                    <td className="py-3 px-3 font-medium text-neutral-900">{m.providerName}</td>
                    <td className="py-3 px-3 font-mono text-neutral-600">{(m.contextLength / 1000).toFixed(0)}K</td>
                    <td className="py-3 px-3 font-mono text-neutral-900 font-semibold">
                      {m.inputCreditsPer1m} / {m.outputCreditsPer1m}
                      {m.cachedInputCreditsPer1m != null && (
                        <div className="text-[10px] font-normal text-neutral-500">
                          cached: {m.cachedInputCreditsPer1m}
                        </div>
                      )}
                    </td>
                    <td className="py-3 px-3 text-neutral-500 text-[11px]">
                      {Array.isArray(m.capabilities) && m.capabilities.length > 0 ? (
                        <div className="flex flex-wrap gap-1">
                          {m.capabilities.map((cap) => (
                            <span key={cap} className="px-1.5 py-0.5 rounded bg-neutral-100 text-neutral-700 font-mono text-[10px]">
                              {cap}
                            </span>
                          ))}
                        </div>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="py-3 px-3 whitespace-nowrap">
                      {m.status === 'active' && !m.ready ? (
                        <span
                          title="Belum ada provider dengan API key untuk model ini"
                          className="inline-flex items-center gap-1.5 font-mono text-[11px] font-medium text-amber-800"
                        >
                          <span className="w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0" aria-hidden="true" />
                          unready
                        </span>
                      ) : m.status === 'active' ? (
                        <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-medium text-neutral-700">
                          <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" aria-hidden="true" />
                          {t.admin.status.active}
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-medium text-neutral-500">
                          <span className="w-1.5 h-1.5 rounded-full bg-neutral-400 shrink-0" aria-hidden="true" />
                          {m.status}
                        </span>
                      )}
                    </td>
                    {canWrite && (
                      <td className="py-3 px-4 text-right">
                        <div className="flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => setEditingId(m.id)}
                            className="inline-flex items-center gap-1 text-xs px-2.5 py-1 rounded-lg border border-neutral-200 bg-white hover:bg-neutral-100 text-neutral-900 font-medium transition-colors cursor-pointer shadow-2xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950"
                          >
                            <Edit3 className="w-3 h-3" />
                            {t.admin.models.editBtn}
                          </button>
                          <button
                            type="button"
                            onClick={() => openDeleteDialog(m)}
                            className="inline-flex items-center gap-1 text-xs px-2.5 py-1 rounded-lg border border-red-200 bg-red-50/50 hover:bg-red-50 text-red-600 hover:text-red-700 font-medium transition-colors cursor-pointer shadow-2xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500"
                            aria-label={`${t.admin.models.deleteBtn} ${m.displayName}`}
                          >
                            <Trash2 className="w-3 h-3" />
                            {t.admin.models.deleteBtn}
                          </button>
                        </div>
                      </td>
                    )}
                  </tr>
                )
              )}
              {search.filtered.length === 0 && search.query.trim() && (
                <tr>
                  <td colSpan={canWrite ? 8 : 7} className="py-8 text-center text-neutral-500">
                    Tidak ada model yang cocok dengan &quot;{search.query.trim()}&quot;.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Delete Confirmation Modal with Impact Preview */}
      {selectedModelForDelete && (
        <div
          onClick={(e) => {
            if (e.target === e.currentTarget && !isPending) closeDeleteDialog();
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs animate-in fade-in duration-150"
        >
          <div
            role="dialog"
            aria-modal="true"
            className="w-full max-w-lg max-h-[85vh] overflow-y-auto rounded-3xl bg-white p-6 shadow-2xl border border-neutral-200 space-y-4 animate-in zoom-in-95 duration-150"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-2xl bg-red-50 border border-red-200 flex items-center justify-center shrink-0">
                  <AlertTriangle className="h-5 w-5 text-red-600" />
                </div>
                <div>
                  <h4 className="text-base font-bold text-neutral-950 font-heading">
                    {t.admin.models.deleteModelTitle}
                  </h4>
                  <p className="text-xs text-neutral-500 font-mono">
                    {selectedModelForDelete.displayName} ({selectedModelForDelete.publicModelId})
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={closeDeleteDialog}
                disabled={isPending}
                className="p-1.5 rounded-lg text-neutral-400 hover:text-neutral-900 hover:bg-neutral-100 cursor-pointer disabled:opacity-50"
                aria-label={t.admin.models.cancelBtn}
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {previewLoading ? (
              <div className="py-8 flex items-center justify-center gap-2 text-xs text-neutral-500 font-mono">
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>{t.admin.models.loadingPreview}</span>
              </div>
            ) : (
              <>
                {previewError && (
                  <div className="p-3 rounded-2xl bg-red-50 border border-red-200 text-xs text-red-900">
                    {previewError}
                  </div>
                )}

                {deletePreview && (
                  <div className="space-y-3">
                    {/* Impact summary */}
                    <div className="p-3.5 rounded-2xl bg-neutral-50 border border-neutral-200/80 space-y-2">
                      <div className="text-[11px] font-mono font-semibold uppercase tracking-wider text-neutral-500">
                        {t.admin.models.impactSummaryTitle}
                      </div>
                      <dl className="grid grid-cols-3 gap-2 text-xs">
                        <div className="p-2 rounded-xl bg-white border border-neutral-200/70">
                          <dt className="text-[11px] text-neutral-500">{t.admin.models.poolEntriesLabel}</dt>
                          <dd className="font-mono font-bold text-neutral-950 mt-0.5 tabular-nums">
                            {deletePreview.poolEntryCount}
                          </dd>
                        </div>
                        <div className="p-2 rounded-xl bg-white border border-neutral-200/70">
                          <dt className="text-[11px] text-neutral-500">{t.admin.models.activePackagesLabel}</dt>
                          <dd className="font-mono font-bold text-neutral-950 mt-0.5 tabular-nums">
                            {deletePreview.activePackages.length}
                          </dd>
                        </div>
                        <div className="p-2 rounded-xl bg-white border border-neutral-200/70">
                          <dt className="text-[11px] text-neutral-500">{t.admin.models.activeRedeemCodesLabel}</dt>
                          <dd className="font-mono font-bold text-neutral-950 mt-0.5 tabular-nums">
                            {deletePreview.activeRedeemCodes.length}
                          </dd>
                        </div>
                      </dl>
                      <p className="text-[11px] text-neutral-500 leading-relaxed">
                        {t.admin.models.historyPreservedNotice}
                      </p>
                    </div>

                    {/* Replacement alias warning */}
                    {deletePreview.replacementReferencers.length > 0 && (
                      <div className="p-3.5 rounded-2xl bg-amber-50 border border-amber-200/90 text-xs text-amber-950 space-y-1">
                        <div className="font-semibold">{t.admin.models.replacementWarningTitle}</div>
                        <ul className="list-disc list-inside font-mono text-[11px] text-amber-900">
                          {deletePreview.replacementReferencers.map((ref) => (
                            <li key={ref.id}>{ref.publicModelId} ({ref.displayName})</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {/* Blockers */}
                    {!deletePreview.canDelete ? (
                      <div className="p-3.5 rounded-2xl bg-red-50 border border-red-200 text-xs text-red-900 space-y-2">
                        <div className="font-bold">{t.admin.models.blockersTitle}</div>
                        <ul className="list-disc list-inside text-[11px] space-y-0.5">
                          {deletePreview.blockers.activeEntitlements > 0 && (
                            <li>
                              <strong className="font-mono">{deletePreview.blockers.activeEntitlements}</strong>{' '}
                              {t.admin.models.blockerEntitlements}
                            </li>
                          )}
                          {deletePreview.blockers.activeReservations > 0 && (
                            <li>
                              <strong className="font-mono">{deletePreview.blockers.activeReservations}</strong>{' '}
                              {t.admin.models.blockerReservations}
                            </li>
                          )}
                          {deletePreview.blockers.openPayments > 0 && (
                            <li>
                              <strong className="font-mono">{deletePreview.blockers.openPayments}</strong>{' '}
                              {t.admin.models.blockerOpenPayments}
                            </li>
                          )}
                          {deletePreview.blockers.unredeemedGiftCards > 0 && (
                            <li>
                              <strong className="font-mono">{deletePreview.blockers.unredeemedGiftCards}</strong>{' '}
                              {t.admin.models.blockerGiftCards}
                            </li>
                          )}
                        </ul>
                        <p className="text-[11px] text-red-800">{t.admin.models.blockerHint}</p>
                      </div>
                    ) : (
                      <>
                        {deletePreview.hasHistory && (
                          <div className="p-3 rounded-2xl bg-neutral-100/80 border border-neutral-200 text-[11px] text-neutral-700">
                            {t.admin.models.usedModelHint}
                          </div>
                        )}

                        {(needsPackageConsent || needsCodeConsent) && (
                          <div className="p-3.5 rounded-2xl bg-amber-50/70 border border-amber-200/90 space-y-2.5 text-xs text-neutral-900">
                            <div className="text-[11px] font-mono font-semibold uppercase tracking-wider text-amber-900">
                              {t.admin.models.consentTitle}
                            </div>
                            {needsPackageConsent && (
                              <label className="flex items-start gap-2.5 cursor-pointer">
                                <input
                                  type="checkbox"
                                  checked={consentPackages}
                                  onChange={(e) => setConsentPackages(e.target.checked)}
                                  className="mt-0.5 rounded border-neutral-300 text-neutral-950 focus:ring-neutral-950"
                                />
                                <span>
                                  <span className="font-medium">
                                    {t.admin.models.consentDeactivatePackages.replace(
                                      '{n}',
                                      String(deletePreview.activePackages.length),
                                    )}
                                  </span>
                                  <span className="block text-[11px] font-mono text-neutral-600 mt-0.5">
                                    {deletePreview.activePackages.map((p) => p.name).join(', ')}
                                  </span>
                                </span>
                              </label>
                            )}
                            {needsCodeConsent && (
                              <label className="flex items-start gap-2.5 cursor-pointer">
                                <input
                                  type="checkbox"
                                  checked={consentCodes}
                                  onChange={(e) => setConsentCodes(e.target.checked)}
                                  className="mt-0.5 rounded border-neutral-300 text-neutral-950 focus:ring-neutral-950"
                                />
                                <span>
                                  <span className="font-medium">
                                    {t.admin.models.consentDeactivateCodes.replace(
                                      '{n}',
                                      String(deletePreview.activeRedeemCodes.length),
                                    )}
                                  </span>
                                  <span className="block text-[11px] font-mono text-neutral-600 mt-0.5">
                                    {deletePreview.activeRedeemCodes
                                      .slice(0, 5)
                                      .map((c) => c.code)
                                      .join(', ')}
                                    {deletePreview.activeRedeemCodes.length > 5
                                      ? ` +${deletePreview.activeRedeemCodes.length - 5}`
                                      : ''}
                                  </span>
                                </span>
                              </label>
                            )}
                          </div>
                        )}
                      </>
                    )}
                  </div>
                )}
              </>
            )}

            <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-neutral-100">
              <button
                type="button"
                onClick={closeDeleteDialog}
                disabled={isPending}
                className="px-4 py-2 rounded-xl text-xs font-semibold text-neutral-700 hover:bg-neutral-100 transition cursor-pointer disabled:opacity-50"
              >
                {t.admin.models.cancelBtn}
              </button>

              {deletePreview && !deletePreview.canDelete ? (
                <button
                  type="button"
                  onClick={handleDeactivateModel}
                  disabled={isPending || deletePreview.model.status === 'inactive'}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-neutral-950 hover:bg-neutral-800 text-white text-xs font-bold transition shadow-xs cursor-pointer disabled:opacity-50"
                >
                  {isPending ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Power className="w-3.5 h-3.5" />
                  )}
                  <span>{t.admin.models.deactivateBtn}</span>
                </button>
              ) : deletePreview && deletePreview.hasHistory ? (
                <>
                  <button
                    type="button"
                    onClick={handleDeleteModel}
                    disabled={!canConfirmDelete}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl border border-red-200 bg-red-50/60 hover:bg-red-100 text-red-700 text-xs font-semibold transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    {isPending ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Trash2 className="w-3.5 h-3.5" />
                    )}
                    <span>{t.admin.models.deletePermanentBtn}</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleDeactivateModel}
                    disabled={isPending || deletePreview.model.status === 'inactive'}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-neutral-950 hover:bg-neutral-800 text-white text-xs font-bold transition shadow-xs cursor-pointer disabled:opacity-50"
                  >
                    {isPending ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Power className="w-3.5 h-3.5" />
                    )}
                    <span>{t.admin.models.deactivateBtn}</span>
                  </button>
                </>
              ) : (
                deletePreview && (
                  <>
                    {deletePreview.model.status !== 'inactive' && (
                      <button
                        type="button"
                        onClick={handleDeactivateModel}
                        disabled={isPending}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-neutral-200 bg-white hover:bg-neutral-100 text-neutral-800 text-xs font-semibold transition cursor-pointer disabled:opacity-50"
                      >
                        <Power className="w-3.5 h-3.5" />
                        <span>{t.admin.models.deactivateBtn}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={handleDeleteModel}
                      disabled={!canConfirmDelete}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold transition shadow-xs cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      {isPending ? (
                        <>
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          <span>{t.admin.models.processingBtn}</span>
                        </>
                      ) : (
                        <>
                          <Trash2 className="w-3.5 h-3.5" />
                          <span>{t.admin.models.deletePermanentBtn}</span>
                        </>
                      )}
                    </button>
                  </>
                )
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}

