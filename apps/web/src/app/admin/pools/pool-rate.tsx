'use client';

import { useState, useTransition } from 'react';
import { Loader2 } from 'lucide-react';
import type { PoolRateSettings } from '@morphic/db/pool-report';
import { previewIdrPerUsd, updateIdrPerUsd, type RatePreviewResult } from '@/lib/admin-actions/pools';
import { ActionForm } from '../_components/action-form';
import { Field } from '../models/models-forms';
import { fmtNum, monoClass, primaryBtnClass, secondaryBtnClass, tdClass, thClass } from './pool-ui';

export function RatePreview({ preview, en }: { preview: RatePreviewResult; en: boolean }) {
  if (!preview.ok) {
    return (
      <div role="alert" className="rounded-2xl border border-red-200 bg-red-50 p-3 text-xs text-red-900">
        {preview.message}
      </div>
    );
  }
  return (
    <div className="overflow-hidden rounded-2xl border border-neutral-200 bg-neutral-50/40">
      <div className="border-b border-neutral-200 px-3 py-2.5 text-xs text-neutral-700">
        {preview.rows.length === 0 ? (
          en
            ? `At Rp ${fmtNum(preview.newRate, en)} USD, no stored provider cost would change (cost_fx_rate Rp ${fmtNum(preview.currentCostFxRate, en)}).`
            : `Pada Rp ${fmtNum(preview.newRate, en)} USD, tidak ada biaya provider tersimpan yang berubah (cost_fx_rate Rp ${fmtNum(preview.currentCostFxRate, en)}).`
        ) : (
          <>
            {en
              ? `${preview.rows.length} stored provider cost field(s) would change at Rp ${fmtNum(preview.newRate, en)}/USD (cost_fx_rate Rp ${fmtNum(preview.currentCostFxRate, en)}):`
              : `${preview.rows.length} kolom biaya provider tersimpan akan berubah pada Rp ${fmtNum(preview.newRate, en)}/USD (cost_fx_rate Rp ${fmtNum(preview.currentCostFxRate, en)}):`}
          </>
        )}
      </div>
      {preview.rows.length > 0 && (
        <div className="max-h-72 overflow-auto">
          <table className="w-full text-xs">
            <thead className="sticky top-0 border-b border-neutral-200 bg-neutral-50">
              <tr>
                <th className={thClass}>{en ? 'Cost field' : 'Kolom biaya'}</th>
                <th className={thClass}>{en ? 'Side' : 'Sisi'}</th>
                <th className={`${thClass} text-right`}>{en ? 'Old → new' : 'Lama → baru'}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100 bg-white">
              {preview.rows.map((row) => (
                <tr key={`${row.kind}-${row.id}-${row.field}`}>
                  <td className={`${tdClass} break-words`}>{row.label}</td>
                  <td className={`${tdClass} font-mono text-[11px]`}>{row.field}</td>
                  <td className={`${tdClass} whitespace-nowrap text-right font-mono tabular-nums`}>
                    {fmtNum(row.oldValue, en)} → {fmtNum(row.newValue, en)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export function RateForm({
  en,
  rates,
  canWriteFinance,
}: {
  en: boolean;
  rates: PoolRateSettings;
  canWriteFinance: boolean;
}) {
  const [rate, setRate] = useState(String(rates.idrPerUsd));
  const [preview, setPreview] = useState<RatePreviewResult | null>(null);
  const [previewing, startPreview] = useTransition();

  const runPreview = () => {
    const fd = new FormData();
    fd.set('idrPerUsd', rate.trim());
    setPreview(null);
    startPreview(async () => {
      try {
        const result = await previewIdrPerUsd(fd);
        setPreview(result);
      } catch (err) {
        setPreview({
          ok: false,
          message: err instanceof Error ? err.message : en ? 'Could not preview the cost changes.' : 'Tidak bisa menampilkan pratinjau perubahan biaya.',
        });
      }
    });
  };

  const rateControls = (
    <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
      <div className="w-full sm:max-w-xs">
        <Field
          label="IDR/USD rate"
          tip={
            en
              ? 'Whole number between 10,000 and 30,000. Preview first to see every stored cost that changes.'
              : 'Bilangan bulat antara 10.000 dan 30.000. Pratinjau dulu untuk melihat semua biaya tersimpan yang berubah.'
          }
        >
          <input
            name="idrPerUsd"
            aria-label="IDR/USD rate"
            className={monoClass}
            type="number"
            min={10_000}
            max={30_000}
            step={1}
            value={rate}
            onChange={(event) => setRate(event.target.value)}
            required
          />
        </Field>
      </div>
      <button
        type="button"
        onClick={runPreview}
        disabled={previewing}
        className={secondaryBtnClass}
      >
        {previewing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
        {en ? 'Preview cost changes' : 'Pratinjau perubahan biaya'}
      </button>
    </div>
  );

  return (
    <div className="space-y-4">
      {canWriteFinance ? (
        <ActionForm
          action={updateIdrPerUsd}
          submitLabel={en ? 'Update rate' : 'Perbarui kurs'}
          submitClassName={primaryBtnClass}
          toastPlacement="inline"
          confirm={{
            title: en ? 'Change IDR/USD rate' : 'Ubah kurs IDR/USD',
            description: en
              ? `Change IDR/USD rate to Rp ${rate || '?'}? Every stored model and pool-entry provider cost is rescaled by new rate / cost_fx_rate (Rp ${fmtNum(rates.costFxRate, en)}) and logged in the audit trail. The API and checkout use the new rate within 30 seconds.`
              : `Ubah kurs IDR/USD menjadi Rp ${rate || '?'}? Semua biaya provider model dan entri pool yang tersimpan diskalakan ulang dengan kurs baru / cost_fx_rate (Rp ${fmtNum(rates.costFxRate, en)}) dan dicatat di audit. API dan checkout memakai kurs baru dalam 30 detik.`,
            confirmLabel: en ? 'Apply rate' : 'Terapkan kurs',
            tone: 'warning',
          }}
          className="space-y-3"
        >
          {rateControls}
        </ActionForm>
      ) : (
        <div className="space-y-3">
          {rateControls}
          <p className="text-xs text-neutral-500">
            {en
              ? 'Preview is read-only. Updating the rate needs finance write permission.'
              : 'Pratinjau hanya baca. Mengubah kurs membutuhkan izin tulis finance.'}
          </p>
        </div>
      )}
      {preview && <RatePreview preview={preview} en={en} />}
    </div>
  );
}
