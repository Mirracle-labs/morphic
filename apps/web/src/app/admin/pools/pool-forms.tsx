'use client';

import { useState } from 'react';
import { Plus } from 'lucide-react';
import type { PoolReportPool } from '@morphic/db/pool-report';
import { createPool, updatePool } from '@/lib/admin-actions/pools';
import { slugifyPoolDisplayName } from '@/lib/pool-form';
import { ActionForm } from '../_components/action-form';
import { Field } from '../models/models-forms';
import { cardClass, inputClass, monoClass, primaryBtnClass } from './pool-ui';

export interface PoolFormDefaults {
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

export function PoolFields({
  en,
  defaults,
  includeSlug,
  disabled,
  onSlugChange,
  onInputPriceChange,
  onOutputPriceChange,
}: {
  en: boolean;
  defaults: PoolFormDefaults;
  includeSlug: boolean;
  disabled?: boolean;
  onSlugChange?: (value: string) => void;
  onInputPriceChange?: (value: string) => void;
  onOutputPriceChange?: (value: string) => void;
}) {
  const initialSlug = defaults.slug ?? '';
  const [displayName, setDisplayName] = useState(defaults.displayName);
  const [slug, setSlug] = useState(initialSlug);
  const [slugEditedManually, setSlugEditedManually] = useState(
    () => initialSlug !== '' && initialSlug !== slugifyPoolDisplayName(defaults.displayName),
  );

  const handleDisplayNameChange = (nextName: string) => {
    setDisplayName(nextName);
    if (includeSlug && !slugEditedManually) {
      const nextSlug = slugifyPoolDisplayName(nextName);
      setSlug(nextSlug);
      onSlugChange?.(nextSlug);
    }
  };

  const handleSlugChange = (nextSlug: string) => {
    setSlug(nextSlug);
    setSlugEditedManually(nextSlug.trim() !== '');
    onSlugChange?.(nextSlug);
  };

  return (
    <div className="grid grid-cols-1 gap-x-4 gap-y-4 sm:grid-cols-2 md:grid-cols-4">
      <Field
        label={en ? 'Display name' : 'Nama tampilan'}
        tip={
          en
            ? 'Name shown on pricing and model cards. Auto-fills the slug unless edited manually.'
            : 'Nama yang ditampilkan di kartu harga dan kartu model. Otomatis mengisi slug kecuali diedit manual.'
        }
      >
        <input
          name="displayName"
          aria-label={en ? 'Display name' : 'Nama tampilan'}
          className={inputClass}
          value={displayName}
          onChange={(e) => handleDisplayNameChange(e.target.value)}
          disabled={disabled}
          required
        />
      </Field>

      {includeSlug && (
        <Field
          label="Slug"
          tip={
            en
              ? 'Clients send this as model: "slug". Auto-generated from Display name, editable anytime, and cannot match any model Public Model ID.'
              : 'Klien mengirim ini sebagai model: "slug". Terisi otomatis dari Nama tampilan, tetap bisa diedit manual, dan tidak boleh sama dengan Public Model ID mana pun.'
          }
        >
          <input
            name="slug"
            aria-label="Pool slug"
            className={monoClass}
            placeholder="fast-chat"
            pattern="^[a-z][a-z0-9-]{1,31}$"
            maxLength={32}
            value={slug}
            onChange={(e) => handleSlugChange(e.target.value)}
            disabled={disabled}
            required
          />
        </Field>
      )}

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

export function CreatePoolForm({ en }: { en: boolean }) {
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

export function EditPoolForm({ pool, en }: { pool: PoolReportPool; en: boolean }) {
  const [slug, setSlug] = useState(pool.settings.slug);
  const [inputPrice, setInputPrice] = useState(String(pool.settings.inputCreditsPer1m));
  const [outputPrice, setOutputPrice] = useState(String(pool.settings.outputCreditsPer1m));
  const defaults: PoolFormDefaults = {
    slug: pool.settings.slug,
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
  const slugChanged = slug.trim() !== pool.settings.slug;
  const pricesChanged =
    Number(inputPrice) !== pool.settings.inputCreditsPer1m ||
    Number(outputPrice) !== pool.settings.outputCreditsPer1m;

  const confirm =
    slugChanged || pricesChanged
      ? {
          title:
            slugChanged && pricesChanged
              ? en
                ? 'Change pool slug and price'
                : 'Ubah slug dan harga pool'
              : slugChanged
                ? en
                  ? 'Change pool slug'
                  : 'Ubah slug pool'
                : en
                  ? 'Change pool price'
                  : 'Ubah harga pool',
          description: [
            slugChanged
              ? en
                ? `Rename slug from "${pool.settings.slug}" to "${slug.trim() || '?'}"? Clients still sending "${pool.settings.slug}" will receive 404 until updated.`
                : `Ubah slug dari "${pool.settings.slug}" ke "${slug.trim() || '?'}"? Klien yang masih mengirim "${pool.settings.slug}" akan menerima 404 sampai diperbarui.`
              : null,
            pricesChanged
              ? en
                ? `Save the new pool price (input ${inputPrice || '?'} / output ${outputPrice || '?'} credits per 1M)? New pool requests use it, and the API picks the change up within 30 seconds. Direct model IDs keep their own prices.`
                : `Simpan harga pool baru (input ${inputPrice || '?'} / output ${outputPrice || '?'} kredit per 1M)? Request pool baru memakainya, dan API mengambil perubahan dalam 30 detik. ID model langsung tetap memakai harganya sendiri.`
              : null,
          ]
            .filter(Boolean)
            .join(' '),
          confirmLabel: en ? 'Save changes' : 'Simpan perubahan',
          tone: 'warning' as const,
        }
      : undefined;

  return (
    <ActionForm
      action={updatePool}
      submitLabel={en ? 'Save settings' : 'Simpan pengaturan'}
      submitClassName={primaryBtnClass}
      toastPlacement="inline"
      confirm={confirm}
      className="space-y-4"
    >
      <input type="hidden" name="id" value={pool.settings.id} />
      <PoolFields
        en={en}
        defaults={defaults}
        includeSlug
        onSlugChange={setSlug}
        onInputPriceChange={setInputPrice}
        onOutputPriceChange={setOutputPrice}
      />
    </ActionForm>
  );
}
