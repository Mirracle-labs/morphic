'use client';

import { useState, useTransition } from 'react';
import Link from 'next/link';
import { Loader2, Pencil, Plus, Power, Trash2 } from 'lucide-react';
import type {
  PoolMemberReport,
  PoolRateSettings,
  PoolReport,
  PoolReportPool,
} from '@morphic/db/pool-report';
import {
  activatePool,
  createPool,
  deactivatePool,
  deletePool,
  previewIdrPerUsd,
  updateIdrPerUsd,
  updatePool,
  type RatePreviewResult,
} from '@/lib/admin-actions';
import { useTranslation } from '@/lib/i18n';
import { ActionForm } from '../action-form';
import { Field } from '../models/models-forms';

const inputClass =
  'w-full px-3 py-2 text-xs rounded-xl border border-neutral-200 bg-neutral-50 text-neutral-900 placeholder:text-neutral-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-950 disabled:opacity-60';
const monoClass = `${inputClass} font-mono`;
const cardClass = 'rounded-2xl border border-neutral-200/90 bg-white shadow-xs';
const primaryBtnClass =
  'inline-flex items-center justify-center gap-1.5 rounded-xl bg-neutral-950 px-4 py-2 text-xs font-bold text-white hover:bg-neutral-800 cursor-pointer disabled:cursor-not-allowed disabled:opacity-50';
const secondaryBtnClass =
  'inline-flex items-center justify-center gap-1.5 rounded-xl border border-neutral-200 bg-white px-3 py-2 text-xs font-semibold text-neutral-800 hover:bg-neutral-50 cursor-pointer disabled:cursor-not-allowed disabled:opacity-50';
const dangerBtnClass =
  'inline-flex items-center justify-center gap-1.5 rounded-xl border border-red-200 bg-white px-3 py-2 text-xs font-semibold text-red-600 hover:bg-red-50 cursor-pointer disabled:cursor-not-allowed disabled:opacity-50';
const thClass =
  'whitespace-nowrap px-3 py-2.5 text-left font-mono text-[10px] font-semibold uppercase tracking-wider text-neutral-500';
const tdClass = 'px-3 py-2.5 align-top text-xs text-neutral-700';

function fmtNum(value: number | null | undefined, en: boolean, maxDigits = 0): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return new Intl.NumberFormat(en ? 'en-US' : 'id-ID', { maximumFractionDigits: maxDigits }).format(value);
}

function fmtCompact(value: number | null | undefined, en: boolean): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return new Intl.NumberFormat(en ? 'en-US' : 'id-ID', {
    notation: 'compact',
    maximumFractionDigits: 1,
  }).format(value);
}

function fmtPct(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${value.toFixed(2)}%`;
}

function fmtTime(iso: string): string {
  return `${iso.slice(0, 16).replace('T', ' ')} UTC`;
}

interface PoolFormDefaults {
  slug?: string;
  displayName: string;
  description: string;
  descriptionId: string;
  inputCreditsPer1m: number;
  outputCreditsPer1m: number;
  cachedInputCreditsPer1m: number | null;
  marginFloorPercent: number;
  floorEnabled: boolean;
  status: 'active' | 'inactive';
  sortOrder: number;
  maxAttempts: number;
  stickyTtlSeconds: number;
  shareWindowMinutes: number;
  shareMinSample: number;
}

function PoolFields({
  en,
  defaults,
  includeSlug,
  disabled,
  onInputPriceChange,
  onOutputPriceChange,
}: {
  en: boolean;
  defaults: PoolFormDefaults;
  includeSlug: boolean;
  disabled?: boolean;
  onInputPriceChange?: (value: string) => void;
  onOutputPriceChange?: (value: string) => void;
}) {
  return (
    <div className="grid grid-cols-1 gap-x-4 gap-y-4 sm:grid-cols-2 md:grid-cols-4">
      {includeSlug && (
        <Field
          label="Slug"
          tip={
            en
              ? 'Clients send this as model: "slug". It cannot be changed later and cannot match any model Public Model ID.'
              : 'Klien mengirim ini sebagai model: "slug". Tidak bisa diubah setelah dibuat dan tidak boleh sama dengan Public Model ID mana pun.'
          }
        >
          <input
            name="slug"
            aria-label="Pool slug"
            className={monoClass}
            placeholder="fast-chat"
            pattern="^[a-z][a-z0-9-]{1,31}$"
            maxLength={32}
            defaultValue={defaults.slug ?? ''}
            disabled={disabled}
            required
          />
        </Field>
      )}

      <Field
        label={en ? 'Display name' : 'Nama tampilan'}
        tip={
          en
            ? 'Name shown on pricing and model cards.'
            : 'Nama yang ditampilkan di kartu harga dan kartu model.'
        }
      >
        <input
          name="displayName"
          aria-label={en ? 'Display name' : 'Nama tampilan'}
          className={inputClass}
          defaultValue={defaults.displayName}
          disabled={disabled}
          required
        />
      </Field>

      <Field
        label={en ? 'Status' : 'Status'}
        tip={
          en
            ? 'Inactive removes the pool from public cards and stops pool routing; member models still work by their own IDs.'
            : 'Nonaktif menyembunyikan pool dari kartu publik dan menghentikan routing pool; model anggota tetap jalan lewat ID masing-masing.'
        }
      >
        <select
          name="status"
          aria-label={en ? 'Pool status' : 'Status pool'}
          className={inputClass}
          defaultValue={defaults.status}
          disabled={disabled}
        >
          <option value="active">{en ? 'Active' : 'Aktif'}</option>
          <option value="inactive">{en ? 'Inactive' : 'Nonaktif'}</option>
        </select>
      </Field>

      <Field
        label={en ? 'Description (English)' : 'Deskripsi (Inggris)'}
        tip={
          en
            ? 'Shown on pool cards for English pages. Leave empty to show no description.'
            : 'Ditampilkan di kartu pool untuk halaman bahasa Inggris. Kosongkan bila tidak perlu deskripsi.'
        }
        span="sm:col-span-2"
      >
        <input
          name="description"
          aria-label={en ? 'English description' : 'Deskripsi bahasa Inggris'}
          className={inputClass}
          defaultValue={defaults.description}
          disabled={disabled}
          maxLength={1000}
        />
      </Field>

      <Field
        label={en ? 'Description (Indonesian)' : 'Deskripsi (Indonesia)'}
        tip={
          en
            ? 'Shown on pool cards for Indonesian pages. If empty, the English description is shown instead.'
            : 'Ditampilkan di kartu pool untuk halaman bahasa Indonesia. Bila kosong, deskripsi bahasa Inggris yang dipakai.'
        }
        span="sm:col-span-2"
      >
        <input
          name="descriptionId"
          aria-label={en ? 'Indonesian description' : 'Deskripsi bahasa Indonesia'}
          className={inputClass}
          defaultValue={defaults.descriptionId}
          disabled={disabled}
          maxLength={1000}
        />
      </Field>

      <Field
        label={en ? 'Input credits / 1M' : 'Kredit input / 1M'}
        tip={
          en
            ? 'Credits charged per 1M input tokens for requests sent to this pool. Direct model IDs keep their own prices.'
            : 'Kredit yang ditagihkan per 1M token input untuk request ke pool ini. ID model langsung tetap memakai harganya sendiri.'
        }
      >
        <input
          name="inputCreditsPer1m"
          aria-label={en ? 'Input credits per 1M' : 'Kredit input per 1M'}
          className={monoClass}
          type="number"
          min={1}
          step={1}
          defaultValue={defaults.inputCreditsPer1m}
          onChange={(event) => onInputPriceChange?.(event.target.value)}
          disabled={disabled}
          required
        />
      </Field>

      <Field
        label={en ? 'Output credits / 1M' : 'Kredit output / 1M'}
        tip={
          en
            ? 'Credits charged per 1M output tokens for requests sent to this pool. Direct model IDs keep their own prices.'
            : 'Kredit yang ditagihkan per 1M token output untuk request ke pool ini. ID model langsung tetap memakai harganya sendiri.'
        }
      >
        <input
          name="outputCreditsPer1m"
          aria-label={en ? 'Output credits per 1M' : 'Kredit output per 1M'}
          className={monoClass}
          type="number"
          min={1}
          step={1}
          defaultValue={defaults.outputCreditsPer1m}
          onChange={(event) => onOutputPriceChange?.(event.target.value)}
          disabled={disabled}
          required
        />
      </Field>

      <Field
        label={en ? 'Cached input credits / 1M' : 'Kredit input cache / 1M'}
        tip={
          en
            ? 'Credits charged per 1M cached input tokens for requests sent to this pool. Leave empty to use the input price.'
            : 'Kredit yang ditagihkan per 1M token input cache untuk request ke pool ini. Kosongkan untuk memakai harga input.'
        }
      >
        <input
          name="cachedInputCreditsPer1m"
          aria-label={en ? 'Cached input credits per 1M' : 'Kredit input cache per 1M'}
          className={monoClass}
          type="number"
          min={1}
          step={1}
          placeholder={en ? 'Same as input' : 'Sama dengan input'}
          defaultValue={defaults.cachedInputCreditsPer1m ?? ''}
          disabled={disabled}
        />
      </Field>

      <Field
        label={en ? 'Margin floor (%)' : 'Batas margin (%)'}
        tip={
          en
            ? 'When the floor is on, a member whose cost is above pool price × (1 − floor %) is not routed pool requests.'
            : 'Saat floor aktif, anggota yang biayanya di atas harga pool × (1 − floor %) tidak mendapat request pool.'
        }
      >
        <input
          name="marginFloorBps"
          aria-label={en ? 'Margin floor percent' : 'Persentase batas margin'}
          className={monoClass}
          type="number"
          min={0}
          max={100}
          step={0.01}
          defaultValue={defaults.marginFloorPercent}
          disabled={disabled}
        />
      </Field>

      <Field
        label={en ? 'Floor enabled' : 'Aktifkan floor'}
        tip={
          en
            ? 'When on, members below the floor are excluded from pool routing. When off, only members whose cost is above the pool price are excluded.'
            : 'Saat aktif, anggota di bawah floor dikecualikan dari routing pool. Saat nonaktif, hanya anggota yang biayanya di atas harga pool yang dikecualikan.'
        }
      >
        <label className="flex min-h-[34px] items-center gap-2 text-xs font-medium text-neutral-800">
          <input
            name="floorEnabled"
            type="checkbox"
            defaultChecked={defaults.floorEnabled}
            disabled={disabled}
            className="h-4 w-4 rounded border-neutral-300"
          />
          <span>{en ? 'On' : 'Aktif'}</span>
        </label>
      </Field>

      <Field
        label={en ? 'Sort order' : 'Urutan'}
        tip={
          en
            ? 'Lower numbers show first on pricing and model cards.'
            : 'Angka lebih kecil tampil lebih dulu di kartu harga dan kartu model.'
        }
      >
        <input
          name="sortOrder"
          aria-label="Sort order"
          className={monoClass}
          type="number"
          min={0}
          step={1}
          defaultValue={defaults.sortOrder}
          disabled={disabled}
        />
      </Field>

      <Field
        label={en ? 'Max attempts' : 'Maksimal percobaan'}
        tip={
          en
            ? 'Maximum upstream attempts per pool request before failing. Higher values tolerate more provider errors but can add latency.'
            : 'Maksimal percobaan upstream per request pool sebelum gagal. Nilai lebih tinggi lebih tahan error provider tetapi bisa menambah latensi.'
        }
      >
        <input
          name="maxAttempts"
          aria-label="Max attempts"
          className={monoClass}
          type="number"
          min={1}
          step={1}
          defaultValue={defaults.maxAttempts}
          disabled={disabled}
        />
      </Field>

      <Field
        label={en ? 'Sticky TTL (seconds)' : 'TTL sticky (detik)'}
        tip={
          en
            ? 'How long a conversation stays on the same member model after first use. 0 turns stickiness off.'
            : 'Berapa lama percakapan tetap di model anggota yang sama setelah pemakaian pertama. 0 mematikan sticky.'
        }
      >
        <input
          name="stickyTtlSeconds"
          aria-label="Sticky TTL seconds"
          className={monoClass}
          type="number"
          min={0}
          step={1}
          defaultValue={defaults.stickyTtlSeconds}
          disabled={disabled}
        />
      </Field>

      <Field
        label={en ? 'Share window (minutes)' : 'Jendela share (menit)'}
        tip={
          en
            ? 'Window used to measure each member’s recent share of pool traffic for share caps.'
            : 'Jendela untuk mengukur porsi trafik pool terbaru tiap anggota untuk batas share.'
        }
      >
        <input
          name="shareWindowMinutes"
          aria-label="Share window minutes"
          className={monoClass}
          type="number"
          min={1}
          max={1440}
          step={1}
          defaultValue={defaults.shareWindowMinutes}
          disabled={disabled}
        />
      </Field>

      <Field
        label={en ? 'Share min sample' : 'Sample minimum share'}
        tip={
          en
            ? 'Minimum requests in the window before share caps apply. Lower values enforce caps sooner.'
            : 'Minimum request dalam jendela sebelum batas share berlaku. Nilai lebih rendah menegakkan batas lebih cepat.'
        }
      >
        <input
          name="shareMinSample"
          aria-label="Share minimum sample"
          className={monoClass}
          type="number"
          min={0}
          step={1}
          defaultValue={defaults.shareMinSample}
          disabled={disabled}
        />
      </Field>
    </div>
  );
}

function CreatePoolForm({ en }: { en: boolean }) {
  const defaults: PoolFormDefaults = {
    slug: '',
    displayName: '',
    description: '',
    descriptionId: '',
    inputCreditsPer1m: 1000,
    outputCreditsPer1m: 2000,
    cachedInputCreditsPer1m: null,
    marginFloorPercent: 15,
    floorEnabled: true,
    status: 'active',
    sortOrder: 0,
    maxAttempts: 4,
    stickyTtlSeconds: 1800,
    shareWindowMinutes: 60,
    shareMinSample: 20,
  };
  return (
    <section className={`${cardClass} p-4 sm:p-5`}>
      <h2 className="font-heading text-base font-bold text-neutral-950">
        {en ? 'Create a pool' : 'Buat pool baru'}
      </h2>
      <p className="mt-1 text-xs text-neutral-500">
        {en
          ? 'Pool requests use the pool price; member models keep billing direct requests at their own prices.'
          : 'Request ke pool memakai harga pool; model anggota tetap menagih request langsung dengan harga masing-masing.'}
      </p>
      <div className="mt-4">
        <ActionForm
          action={createPool}
          submitLabel={en ? 'Create pool' : 'Buat pool'}
          submitIcon={<Plus className="h-3.5 w-3.5" />}
          submitClassName={primaryBtnClass}
          resetOnSuccess
          toastPlacement="inline"
          className="space-y-4"
        >
          <PoolFields en={en} defaults={defaults} includeSlug />
        </ActionForm>
      </div>
    </section>
  );
}

function EditPoolForm({ pool, en }: { pool: PoolReportPool; en: boolean }) {
  const [inputPrice, setInputPrice] = useState(String(pool.settings.inputCreditsPer1m));
  const [outputPrice, setOutputPrice] = useState(String(pool.settings.outputCreditsPer1m));
  const defaults: PoolFormDefaults = {
    displayName: pool.settings.displayName,
    description: pool.settings.description ?? '',
    descriptionId: pool.settings.descriptionId ?? '',
    inputCreditsPer1m: pool.settings.inputCreditsPer1m,
    outputCreditsPer1m: pool.settings.outputCreditsPer1m,
    cachedInputCreditsPer1m: pool.settings.cachedInputCreditsPer1m ?? null,
    marginFloorPercent: pool.settings.marginFloorBps / 100,
    floorEnabled: pool.settings.floorEnabled,
    status: pool.settings.status === 'inactive' ? 'inactive' : 'active',
    sortOrder: pool.settings.sortOrder,
    maxAttempts: pool.settings.maxAttempts,
    stickyTtlSeconds: pool.settings.stickyTtlSeconds,
    shareWindowMinutes: pool.settings.shareWindowMinutes,
    shareMinSample: pool.settings.shareMinSample,
  };
  const pricesChanged =
    Number(inputPrice) !== pool.settings.inputCreditsPer1m ||
    Number(outputPrice) !== pool.settings.outputCreditsPer1m;

  return (
    <ActionForm
      action={updatePool}
      submitLabel={en ? 'Save settings' : 'Simpan pengaturan'}
      submitClassName={primaryBtnClass}
      toastPlacement="inline"
      confirm={
        pricesChanged
          ? {
              title: en ? 'Change pool price' : 'Ubah harga pool',
              description: en
                ? `Save the new pool price (input ${inputPrice || '?'} / output ${outputPrice || '?'} credits per 1M)? New pool requests use it, and the API picks the change up within 30 seconds. Direct model IDs keep their own prices.`
                : `Simpan harga pool baru (input ${inputPrice || '?'} / output ${outputPrice || '?'} kredit per 1M)? Request pool baru memakainya, dan API mengambil perubahan dalam 30 detik. ID model langsung tetap memakai harganya sendiri.`,
              confirmLabel: en ? 'Save price' : 'Simpan harga',
              tone: 'warning',
            }
          : undefined
      }
      className="space-y-4"
    >
      <input type="hidden" name="id" value={pool.settings.id} />
      <PoolFields
        en={en}
        defaults={defaults}
        includeSlug={false}
        onInputPriceChange={setInputPrice}
        onOutputPriceChange={setOutputPrice}
      />
    </ActionForm>
  );
}

function SettingsReadonly({ en, pool }: { en: boolean; pool: PoolReportPool }) {
  const settings = pool.settings;
  const items: Array<[string, string]> = [
    [en ? 'Slug' : 'Slug', settings.slug],
    [en ? 'Status' : 'Status', settings.status === 'active' ? (en ? 'Active' : 'Aktif') : en ? 'Inactive' : 'Nonaktif'],
    [
      en ? 'Price' : 'Harga',
      en
        ? `${fmtNum(settings.inputCreditsPer1m, en)} / ${fmtNum(settings.outputCreditsPer1m, en)} credits per 1M`
        : `${fmtNum(settings.inputCreditsPer1m, en)} / ${fmtNum(settings.outputCreditsPer1m, en)} kredit per 1M`,
    ],
    [
      en ? 'Cached input price' : 'Harga input cache',
      settings.cachedInputCreditsPer1m === null || settings.cachedInputCreditsPer1m === undefined
        ? en
          ? 'Same as input'
          : 'Sama dengan input'
        : `${fmtNum(settings.cachedInputCreditsPer1m, en)} ${en ? 'credits per 1M' : 'kredit per 1M'}`,
    ],
    [
      en ? 'Margin floor' : 'Batas margin',
      `${fmtNum(settings.marginFloorBps / 100, en, 2)}% (${settings.floorEnabled ? (en ? 'on' : 'aktif') : en ? 'off' : 'nonaktif'})`,
    ],
    [en ? 'Sort order' : 'Urutan', String(settings.sortOrder)],
    [en ? 'Max attempts' : 'Maksimal percobaan', String(settings.maxAttempts)],
    [en ? 'Sticky TTL' : 'TTL sticky', `${settings.stickyTtlSeconds}s`],
    [en ? 'Share window' : 'Jendela share', `${settings.shareWindowMinutes} ${en ? 'min' : 'menit'}`],
    [en ? 'Share min sample' : 'Sample minimum share', String(settings.shareMinSample)],
  ];
  return (
    <dl className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-3">
      {items.map(([label, value]) => (
        <div key={label} className="rounded-xl border border-neutral-100 bg-neutral-50/60 px-3 py-2">
          <dt className="font-mono text-[10px] font-semibold uppercase tracking-wider text-neutral-500">{label}</dt>
          <dd className="mt-0.5 break-words font-medium text-neutral-900">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function FlagBadges({ member, en }: { member: PoolMemberReport; en: boolean }) {
  const badges: Array<{ key: string; label: string; className: string }> = [];
  if (member.flags.noCostSet) {
    badges.push({
      key: 'no-cost',
      label: en ? 'no cost set' : 'biaya belum diisi',
      className: 'border-neutral-200 bg-neutral-100 text-neutral-700',
    });
  }
  if (member.flags.costAboveFloor) {
    badges.push({
      key: 'above-floor',
      label: en ? 'cost above floor' : 'biaya di atas floor',
      className: 'border-amber-200 bg-amber-50 text-amber-900',
    });
  }
  if (member.flags.costAbovePoolPrice) {
    badges.push({
      key: 'above-price',
      label: en ? 'cost above pool price' : 'biaya di atas harga pool',
      className: 'border-red-200 bg-red-50 text-red-800',
    });
  }
  if (member.flags.costAboveCachedLimit) {
    badges.push({
      key: 'above-cached-limit',
      label: en ? 'cached cost above limit' : 'biaya cache di atas batas',
      className: 'border-red-200 bg-red-50 text-red-800',
    });
  }
  if (badges.length === 0) return <span className="text-neutral-400">—</span>;
  return (
    <div className="flex flex-wrap gap-1">
      {badges.map((badge) => (
        <span
          key={badge.key}
          className={`inline-flex whitespace-nowrap rounded-full border px-2 py-0.5 text-[10px] font-semibold ${badge.className}`}
        >
          {badge.label}
        </span>
      ))}
    </div>
  );
}

function PoolMembersTable({ pool, en }: { pool: PoolReportPool; en: boolean }) {
  if (pool.members.length === 0) {
    return (
      <div className="rounded-2xl border border-dashed border-neutral-200 bg-neutral-50/50 px-4 py-8 text-center text-xs text-neutral-500">
        <p>
          {en
            ? 'No models are in this pool yet. Assign member models from Models → Edit model.'
            : 'Belum ada model di pool ini. Atur model anggota lewat Model → Edit model.'}
        </p>
        <Link
          href="/admin/models"
          className="mt-2 inline-flex font-semibold text-neutral-800 underline underline-offset-2 hover:text-neutral-950"
        >
          {en ? 'Open Models' : 'Buka Model'}
        </Link>
      </div>
    );
  }
  return (
    <div className="overflow-hidden rounded-2xl border border-neutral-200/90 bg-white">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[1280px] text-xs">
          <thead className="border-b border-neutral-200/80 bg-neutral-50/60">
            <tr>
              <th className={thClass}>{en ? 'Member model' : 'Model anggota'}</th>
              <th className={`${thClass} text-right`}>{en ? 'Weight' : 'Bobot'}</th>
              <th className={`${thClass} text-right`}>{en ? 'Share cap' : 'Batas share'}</th>
              <th className={`${thClass} text-right`}>{en ? 'Pinned price in/out' : 'Harga model in/out'}</th>
              <th className={`${thClass} text-right`}>{en ? 'Pool price in/out' : 'Harga pool in/out'}</th>
              <th className={`${thClass} text-right`}>{en ? 'Cached price' : 'Harga cache'}</th>
              <th className={`${thClass} text-right`}>{en ? 'Cost in/out' : 'Biaya in/out'}</th>
              <th className={`${thClass} text-right`}>{en ? 'Cached cost' : 'Biaya cache'}</th>
              <th className={`${thClass} text-right`}>{en ? 'Margin in/out' : 'Margin in/out'}</th>
              <th className={`${thClass} text-right`}>{en ? 'Cached margin' : 'Margin cache'}</th>
              <th className={`${thClass} text-right`}>{en ? 'Actual share' : 'Porsi aktual'}</th>
              <th className={thClass}>{en ? 'Flags' : 'Tanda'}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-neutral-100">
            {pool.members.map((member) => (
              <tr key={member.modelId} className="hover:bg-neutral-50/60">
                <td className={tdClass}>
                  <div className="font-semibold text-neutral-950">{member.displayName}</div>
                  <div className="break-all font-mono text-[11px] text-neutral-500">{member.publicModelId}</div>
                  {member.modelStatus !== 'active' && (
                    <div className="mt-1 text-[10px] font-semibold text-neutral-500">{member.modelStatus}</div>
                  )}
                </td>
                <td className={`${tdClass} text-right font-mono tabular-nums`}>
                  {fmtNum(member.poolWeight, en)}
                </td>
                <td className={`${tdClass} text-right font-mono tabular-nums`}>
                  {member.poolMaxShareBps === null ? '—' : fmtPct(member.poolMaxShareBps / 100)}
                </td>
                <td className={`${tdClass} text-right font-mono tabular-nums`}>
                  {fmtNum(member.inputCreditsPer1m, en)} / {fmtNum(member.outputCreditsPer1m, en)}
                </td>
                <td className={`${tdClass} text-right font-mono tabular-nums`}>
                  {fmtNum(pool.settings.inputCreditsPer1m, en)} / {fmtNum(pool.settings.outputCreditsPer1m, en)}
                </td>
                <td className={`${tdClass} text-right font-mono tabular-nums`}>
                  {fmtNum(pool.settings.cachedInputCreditsPer1m ?? pool.settings.inputCreditsPer1m, en)}
                </td>
                <td className={`${tdClass} text-right font-mono tabular-nums`}>
                  {fmtNum(member.effectiveCostInputPer1m, en)} / {fmtNum(member.effectiveCostOutputPer1m, en)}
                </td>
                <td className={`${tdClass} text-right font-mono tabular-nums`}>
                  {fmtNum(member.effectiveCostCachedInputPer1m, en)}
                </td>
                <td className={`${tdClass} text-right font-mono tabular-nums`}>
                  <div
                    className={
                      member.marginInputPct !== null && member.marginInputPct < 0
                        ? 'font-semibold text-red-600'
                        : 'font-semibold text-neutral-900'
                    }
                  >
                    {fmtPct(member.marginInputPct)} / {fmtPct(member.marginOutputPct)}
                  </div>
                  <div className="text-[10px] text-neutral-500">
                    {fmtNum(member.marginInputCredits, en, 2)} / {fmtNum(member.marginOutputCredits, en, 2)}{' '}
                    {en ? 'credits' : 'kredit'}
                  </div>
                </td>
                <td className={`${tdClass} text-right font-mono tabular-nums`}>
                  <div
                    className={
                      member.marginCachedInputPct !== null && member.marginCachedInputPct < 0
                        ? 'font-semibold text-red-600'
                        : 'font-semibold text-neutral-900'
                    }
                  >
                    {fmtPct(member.marginCachedInputPct)}
                  </div>
                  <div className="text-[10px] text-neutral-500">
                    {fmtNum(member.marginCachedInputCredits, en, 2)} {en ? 'credits' : 'kredit'}
                  </div>
                </td>
                <td className={`${tdClass} text-right font-mono tabular-nums`}>
                  <div>{fmtPct(member.usage.sharePct)}</div>
                  <div className="text-[10px] text-neutral-500">
                    {fmtNum(member.usage.requests, en)} req
                  </div>
                </td>
                <td className={tdClass}>
                  <FlagBadges member={member} en={en} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function PoolTotals({ pool, en }: { pool: PoolReportPool; en: boolean }) {
  const totals = pool.totals;
  const tileClass = 'rounded-2xl border border-neutral-200/90 bg-white p-4 shadow-2xs';
  const labelClass = 'text-[11px] font-semibold text-neutral-500';
  const tiles = [
    {
      label: en ? 'Requests' : 'Request',
      value: fmtNum(totals.requests, en),
      sub: `${fmtCompact(totals.promptTokens, en)} in / ${fmtCompact(totals.completionTokens, en)} out`,
    },
    {
      label: en ? 'Revenue (credits)' : 'Pendapatan (kredit)',
      value: fmtNum(totals.revenueCredits, en, 2),
      sub: en ? 'credits charged' : 'kredit ditagihkan',
    },
    {
      label: en ? 'Upstream cost (credits)' : 'Biaya upstream (kredit)',
      value: fmtNum(totals.upstreamCostCredits, en, 2),
      sub: en ? 'at stored provider cost' : 'sesuai biaya provider tersimpan',
    },
    {
      label: 'Margin',
      value: fmtNum(totals.marginCredits, en, 2),
      sub: `${fmtPct(totals.marginPct)} ${en ? 'of revenue' : 'dari pendapatan'}`,
      danger: totals.marginCredits < 0,
    },
    {
      label: en ? 'Pinned equivalent' : 'Setara harga model',
      value: fmtNum(totals.pinnedEquivalentCredits, en, 2),
      sub: en ? 'if billed at member prices' : 'jika ditagih harga anggota',
    },
  ];
  return (
    <div>
      <p className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-neutral-500">
        {en ? 'Totals for the selected period' : 'Total untuk periode terpilih'}
      </p>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
        {tiles.map((tile) => (
          <div key={tile.label} className={tileClass}>
            <div className={labelClass}>{tile.label}</div>
            <div
              className={`mt-1 font-heading text-lg font-extrabold tabular-nums ${
                tile.danger ? 'text-red-600' : 'text-neutral-950'
              }`}
            >
              {tile.value}
            </div>
            <div className="mt-0.5 text-[11px] text-neutral-500">{tile.sub}</div>
          </div>
        ))}
      </div>
      <div className="mt-2 grid gap-2 sm:grid-cols-2">
        <div className="rounded-xl border border-neutral-200 bg-neutral-50/60 px-3 py-2 text-[11px] text-neutral-600">
          <span className="font-semibold text-neutral-800">
            {en ? 'Unknown upstream cost rows:' : 'Baris tanpa biaya upstream diketahui:'}
          </span>{' '}
          <span className="font-mono font-semibold tabular-nums text-neutral-950">
            {fmtNum(totals.unknownCostRequests, en)}
          </span>
        </div>
        <div className="rounded-xl border border-neutral-200 bg-neutral-50/60 px-3 py-2 text-[11px] text-neutral-600">
          <span className="font-semibold text-neutral-800">
            {en ? 'Pool unbilled loss (status error, charge 0, upstream cost > 0):' : 'Kerugian tanpa tagihan pool ini (status error, tagihan 0, biaya upstream > 0):'}
          </span>{' '}
          <span className="font-mono font-semibold tabular-nums text-neutral-950">
            {fmtNum(pool.unbilled.upstreamCostCredits, en, 2)} {en ? 'credits' : 'kredit'} ·{' '}
            {fmtNum(pool.unbilled.count, en)} {en ? 'row(s)' : 'baris'}
          </span>
        </div>
      </div>
    </div>
  );
}

function PoolRecentRequests({ pool, en }: { pool: PoolReportPool; en: boolean }) {
  return (
    <div className="overflow-hidden rounded-2xl border border-neutral-200/90 bg-white">
      <div className="flex flex-col gap-1 border-b border-neutral-100 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
        <h3 className="text-xs font-semibold text-neutral-800">
          {en ? 'Real cost per pool request' : 'Biaya nyata per request pool'}
        </h3>
        <span className="text-[11px] text-neutral-500">
          {en ? 'Latest 100 requests for this pool (all time).' : '100 request terbaru untuk pool ini (sepanjang waktu).'}
        </span>
      </div>
      {pool.recentRequests.length === 0 ? (
        <div className="px-4 py-8 text-center text-xs text-neutral-500">
          {en
            ? 'No pool requests recorded yet. Usage rows will get pool_id and appear here once the API starts recording pool routing (Phase 2).'
            : 'Belum ada request pool tercatat. Baris penggunaan akan mendapat pool_id dan muncul di sini setelah API mulai mencatat routing pool (Phase 2).'}
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[980px] text-xs">
            <thead className="border-b border-neutral-200/80 bg-neutral-50/60">
              <tr>
                <th className={thClass}>{en ? 'Time (UTC)' : 'Waktu (UTC)'}</th>
                <th className={thClass}>{en ? 'User' : 'Pengguna'}</th>
                <th className={thClass}>{en ? 'Served model' : 'Model dilayani'}</th>
                <th className={`${thClass} text-right`}>{en ? 'Tokens in / out' : 'Token in / out'}</th>
                <th className={`${thClass} text-right`}>{en ? 'Charge' : 'Tagihan'}</th>
                <th className={`${thClass} text-right`}>{en ? 'Upstream cost' : 'Biaya upstream'}</th>
                <th className={`${thClass} text-right`}>Margin</th>
                <th className={`${thClass} text-right`}>{en ? 'Pinned equivalent' : 'Setara harga model'}</th>
                <th className={thClass}>Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100">
              {pool.recentRequests.map((row) => (
                <tr key={row.id} className="hover:bg-neutral-50/60">
                  <td className={`${tdClass} whitespace-nowrap font-mono text-[11px]`}>{fmtTime(row.createdAt)}</td>
                  <td className={`${tdClass} break-all`}>{row.userEmail ?? '—'}</td>
                  <td className={tdClass}>
                    <div className="break-all font-mono text-[11px] text-neutral-900">
                      {row.servedModelPublicId ?? row.servedModelDisplayName ?? '—'}
                    </div>
                    {row.servedModelDisplayName && row.servedModelDisplayName !== row.servedModelPublicId && (
                      <div className="text-[10px] text-neutral-500">{row.servedModelDisplayName}</div>
                    )}
                  </td>
                  <td className={`${tdClass} whitespace-nowrap text-right font-mono tabular-nums`}>
                    {fmtNum(row.promptTokens, en)} / {fmtNum(row.completionTokens, en)}
                  </td>
                  <td className={`${tdClass} text-right font-mono tabular-nums`}>{fmtNum(row.chargeCredits, en, 2)}</td>
                  <td className={`${tdClass} text-right font-mono tabular-nums`}>
                    {fmtNum(row.upstreamCostCredits, en, 2)}
                  </td>
                  <td
                    className={`${tdClass} text-right font-mono font-semibold tabular-nums ${
                      row.marginCredits !== null && row.marginCredits < 0
                        ? 'text-red-600'
                        : 'text-neutral-900'
                    }`}
                  >
                    {fmtNum(row.marginCredits, en, 2)}
                  </td>
                  <td className={`${tdClass} text-right font-mono tabular-nums`}>
                    {fmtNum(row.pinnedEquivalentCredits, en, 2)}
                  </td>
                  <td className={tdClass}>
                    <span
                      className={`inline-flex rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                        row.status === 'success'
                          ? 'bg-emerald-50 text-emerald-800'
                          : row.status === 'partial'
                            ? 'bg-amber-50 text-amber-900'
                            : 'bg-red-50 text-red-800'
                      }`}
                    >
                      {row.status}
                    </span>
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

function RatePreview({ preview, en }: { preview: RatePreviewResult; en: boolean }) {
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

function RateForm({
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
