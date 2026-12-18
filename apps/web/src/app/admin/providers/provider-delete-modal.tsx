'use client';

import { AlertTriangle, Loader2, Trash2, X } from 'lucide-react';
import type { ProviderDeleteModalProps } from './provider-types';

export function ProviderDeleteModal({ modalMode, selectedProvider, isPending, closeModal, t, deletePreviewLoading, deletePreviewError, deletePreview, modelChoices, setModelChoices, handleConfirmDelete, canConfirmProviderDelete }: ProviderDeleteModalProps) {
  return (
    <>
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
    </>
  );
}
