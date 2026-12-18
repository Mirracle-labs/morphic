'use client';
import { Pencil, Power, Trash2 } from 'lucide-react';
import type { PoolReport, PoolReportPool } from '@morphic/db/pool-report';
import { activatePool, deactivatePool, deletePool } from '@/lib/admin-actions/pools';
import { useTranslation } from '@/lib/i18n';
import { ActionForm } from '../_components/action-form';
import { cardClass, dangerBtnClass, fmtNum, secondaryBtnClass } from './pool-ui';
import { CreatePoolForm, EditPoolForm } from './pool-forms';
import { RateForm } from './pool-rate';
import { PoolMembersTable, PoolRecentRequests, PoolTotals, SettingsReadonly } from './pool-report-parts';

function PoolCard({ pool, en, canWriteCatalog }: { pool: PoolReportPool; en: boolean; canWriteCatalog: boolean }) {
  const settings = pool.settings;
  return (
    <section className={`${cardClass} overflow-hidden`}>
      <div className="flex flex-col gap-3 border-b border-neutral-100 p-4 sm:flex-row sm:items-start sm:justify-between sm:p-5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="font-heading text-lg font-bold text-neutral-950">{settings.displayName}</h2>
            <code className="rounded-md border border-neutral-200 bg-neutral-50 px-1.5 py-0.5 font-mono text-[11px] text-neutral-700">
              {settings.slug}
            </code>
            <span
              className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
                settings.status === 'active'
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                  : 'border-neutral-200 bg-neutral-100 text-neutral-600'
              }`}
            >
              {settings.status === 'active' ? (en ? 'Active' : 'Aktif') : en ? 'Inactive' : 'Nonaktif'}
            </span>
            <span className="text-[11px] text-neutral-500">
              {en ? `sort ${settings.sortOrder}` : `urutan ${settings.sortOrder}`}
            </span>
          </div>
          <p className="mt-1.5 text-xs text-neutral-600">
            {en
              ? `Price: input ${fmtNum(settings.inputCreditsPer1m, en)} / output ${fmtNum(settings.outputCreditsPer1m, en)} credits per 1M tokens${
                  settings.cachedInputCreditsPer1m != null
                    ? ` · cached input ${fmtNum(settings.cachedInputCreditsPer1m, en)}`
                    : ''
                }. Margin floor: ${fmtNum(settings.marginFloorBps / 100, en, 2)}% (${settings.floorEnabled ? 'on' : 'off'}).`
              : `Harga: input ${fmtNum(settings.inputCreditsPer1m, en)} / output ${fmtNum(settings.outputCreditsPer1m, en)} kredit per 1M token${
                  settings.cachedInputCreditsPer1m != null
                    ? ` · input cache ${fmtNum(settings.cachedInputCreditsPer1m, en)}`
                    : ''
                }. Batas margin: ${fmtNum(settings.marginFloorBps / 100, en, 2)}% (${settings.floorEnabled ? 'aktif' : 'nonaktif'}).`}
          </p>
          <p className="mt-1 text-[11px] text-neutral-500">
            {en
              ? `Max attempts ${settings.maxAttempts} · Sticky TTL ${settings.stickyTtlSeconds}s · Share window ${settings.shareWindowMinutes} min · Min sample ${settings.shareMinSample}`
              : `Maksimal percobaan ${settings.maxAttempts} · TTL sticky ${settings.stickyTtlSeconds} dtk · Jendela share ${settings.shareWindowMinutes} mnt · Sample min ${settings.shareMinSample}`}
          </p>
        </div>
        {canWriteCatalog && (
          <div className="flex flex-wrap items-center gap-2">
            {settings.status === 'active' ? (
              <ActionForm
                action={deactivatePool}
                submitLabel={en ? 'Deactivate' : 'Nonaktifkan'}
                submitIcon={<Power className="h-3.5 w-3.5" />}
                submitClassName={secondaryBtnClass}
                confirm={{
                  title: en ? 'Deactivate pool' : 'Nonaktifkan pool',
                  description: en
                    ? `Deactivate "${settings.displayName}"? Pool requests stop within 30 seconds; member models still work by their own IDs.`
                    : `Nonaktifkan "${settings.displayName}"? Request pool berhenti dalam 30 detik; model anggota tetap jalan lewat ID masing-masing.`,
                  confirmLabel: en ? 'Deactivate pool' : 'Nonaktifkan pool',
                  tone: 'warning',
                }}
              >
                <input type="hidden" name="id" value={settings.id} />
              </ActionForm>
            ) : (
              <ActionForm
                action={activatePool}
                submitLabel={en ? 'Activate' : 'Aktifkan'}
                submitIcon={<Power className="h-3.5 w-3.5" />}
                submitClassName={secondaryBtnClass}
              >
                <input type="hidden" name="id" value={settings.id} />
              </ActionForm>
            )}
            <ActionForm
              action={deletePool}
              submitLabel={en ? 'Delete' : 'Hapus'}
              submitIcon={<Trash2 className="h-3.5 w-3.5" />}
              submitClassName={dangerBtnClass}
              confirm={{
                title: en ? 'Delete pool' : 'Hapus pool',
                description: en
                  ? `Delete "${settings.displayName}" (${settings.slug})? This only works when no models belong to it; pool request history stays.`
                  : `Hapus "${settings.displayName}" (${settings.slug})? Ini hanya berhasil bila tidak ada model yang memakainya; riwayat request pool tetap ada.`,
                confirmLabel: en ? 'Delete pool' : 'Hapus pool',
                tone: 'danger',
              }}
            >
              <input type="hidden" name="id" value={settings.id} />
            </ActionForm>
          </div>
        )}
      </div>

      <div className="space-y-5 p-4 sm:p-5">
        <details className="rounded-2xl border border-neutral-200/90 bg-white">
          <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-3 text-xs font-semibold text-neutral-800 hover:bg-neutral-50">
            <Pencil className="h-3.5 w-3.5 text-neutral-500" />
            {en ? 'Edit pool settings' : 'Ubah pengaturan pool'}
          </summary>
          <div className="border-t border-neutral-100 p-4">
            {canWriteCatalog ? (
              <EditPoolForm pool={pool} en={en} />
            ) : (
              <SettingsReadonly en={en} pool={pool} />
            )}
          </div>
        </details>

        <PoolTotals pool={pool} en={en} />

        <div>
          <div className="mb-2 flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
            <h3 className="text-xs font-semibold text-neutral-800">
              {en ? 'Members' : 'Anggota'} ({pool.members.length})
            </h3>
            <p className="text-[11px] text-neutral-500">
              {en
                ? 'Effective cost is worst-case across enabled provider entries. A pool-entry override applies only when both input/output columns are set; its cached override (null = its input cost) applies with it. Without a complete override, model costs apply; an entry cached override on an incomplete override is ignored only when the model configures input, output and cached cost, else the member cost stays unknown.'
                : 'Biaya efektif adalah kasus terburuk dari entri provider yang aktif. Override entri pool hanya berlaku bila kedua kolom input/output diisi; override cached-nya (null = biaya input entri) ikut berlaku. Tanpa override lengkap, biaya model dipakai; override cached pada override tidak lengkap diabaikan hanya bila model mengisi biaya input, output, dan cached, selain itu biaya anggota tetap tidak diketahui.'}
            </p>
          </div>
          <PoolMembersTable pool={pool} en={en} />
          <p className="mt-2 text-[11px] leading-relaxed text-neutral-500">
            {en
              ? 'Members marked no cost set, cost above floor or cost above pool price will not serve pool requests. Actual share uses this report period\'s usage rows; the router share cap counts successful/partial serves in 5-minute buckets over the pool share window (Redis or bounded memory), so the two can differ if the period differs, error rows exist, or Redis is unavailable.'
              : 'Anggota bertanda biaya belum diisi, biaya di atas floor, atau biaya di atas harga pool tidak akan melayani request pool. Porsi aktual memakai baris penggunaan periode laporan ini; batas share router menghitung layanan sukses/parsial dalam bucket 5 menit sepanjang jendela share pool (Redis atau memori terbatas), sehingga keduanya bisa berbeda bila periode berbeda, ada baris error, atau Redis tidak tersedia.'}
          </p>
        </div>

        <PoolRecentRequests pool={pool} en={en} />
      </div>
    </section>
  );
}

export function PoolsClient({
  report,
  canWriteCatalog,
  canWriteFinance,
}: {
  report: PoolReport;
  canWriteCatalog: boolean;
  canWriteFinance: boolean;
}) {
  const { locale } = useTranslation();
  const en = locale === 'en';

  return (
    <div className="space-y-6">
      <div className="grid gap-4 lg:grid-cols-3">
        <section className={`${cardClass} p-4 sm:p-5 lg:col-span-2`}>
          <h2 className="font-heading text-base font-bold text-neutral-950">
            {en ? 'IDR/USD cost rate' : 'Kurs biaya IDR/USD'}
          </h2>
          <p className="mt-1 text-xs leading-relaxed text-neutral-500">
            {en
              ? `Current stored rates: IDR/USD Rp ${fmtNum(report.rates.idrPerUsd, en)} and cost_fx_rate Rp ${fmtNum(report.rates.costFxRate, en)}. Updating rescales every stored model and pool-entry provider cost by the new rate / cost_fx_rate. Preview first to see old → new values.`
              : `Kurs tersimpan saat ini: IDR/USD Rp ${fmtNum(report.rates.idrPerUsd, en)} dan cost_fx_rate Rp ${fmtNum(report.rates.costFxRate, en)}. Memperbarui akan menskalakan ulang semua biaya provider model dan entri pool tersimpan dengan kurs baru / cost_fx_rate. Pratinjau dulu untuk melihat nilai lama → baru.`}
          </p>
          <div className="mt-3 flex flex-wrap gap-2 text-[11px] font-mono">
            <span className="rounded-full border border-neutral-200 bg-neutral-50 px-2.5 py-1 text-neutral-700">
              idr_per_usd: Rp {fmtNum(report.rates.idrPerUsd, en)}
            </span>
            <span className="rounded-full border border-neutral-200 bg-neutral-50 px-2.5 py-1 text-neutral-700">
              cost_fx_rate: Rp {fmtNum(report.rates.costFxRate, en)}
            </span>
          </div>
          <div className="mt-4">
            <RateForm en={en} rates={report.rates} canWriteFinance={canWriteFinance} />
          </div>
        </section>

        <section className={`${cardClass} p-4 sm:p-5`}>
          <h2 className="font-heading text-base font-bold text-neutral-950">
            {en ? 'Unbilled loss — all requests' : 'Kerugian tanpa tagihan — semua request'}
          </h2>
          <p className="mt-1 text-xs leading-relaxed text-neutral-500">
            {en
              ? 'All requests in the selected period (not only pool requests) with status error that charged 0 credits while recording upstream cost > 0. Per-pool figures are shown in each pool below.'
              : 'Semua request di periode terpilih (bukan hanya request pool) berstatus error yang menagih 0 kredit tetapi mencatat biaya upstream > 0. Angka per pool ditampilkan di tiap pool di bawah.'}
          </p>
          <div className="mt-3 font-heading text-2xl font-extrabold tabular-nums text-neutral-950">
            {fmtNum(report.unbilled.upstreamCostCredits, en, 2)}{' '}
            <span className="text-xs font-semibold text-neutral-500">{en ? 'credits' : 'kredit'}</span>
          </div>
          <div className="mt-1 text-[11px] text-neutral-500">
            {en
              ? `${fmtNum(report.unbilled.count, en)} request(s)`
              : `${fmtNum(report.unbilled.count, en)} request`}
          </div>
        </section>
      </div>

      {canWriteCatalog ? (
        <CreatePoolForm en={en} />
      ) : (
        <p className="rounded-2xl border border-neutral-200 bg-white px-4 py-3 text-xs text-neutral-600 shadow-2xs">
          {en
            ? 'Creating and editing pools needs catalog write permission. Pool settings and costs are still visible below.'
            : 'Membuat dan mengubah pool membutuhkan izin tulis catalog. Pengaturan dan biaya pool tetap terlihat di bawah.'}
        </p>
      )}

      {report.pools.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-neutral-200 bg-white px-4 py-10 text-center text-xs text-neutral-500">
          {en
            ? 'No pools exist yet. Create one above to price a pool slug and inspect member costs.'
            : 'Belum ada pool. Buat di atas untuk memberi harga slug pool dan memeriksa biaya anggotanya.'}
        </div>
      ) : (
        <div className="space-y-5">
          {report.pools.map((pool) => (
            <PoolCard key={pool.settings.id} pool={pool} en={en} canWriteCatalog={canWriteCatalog} />
          ))}
        </div>
      )}
    </div>
  );
}
