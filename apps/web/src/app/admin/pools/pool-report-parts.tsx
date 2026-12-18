'use client';

import Link from 'next/link';
import type { PoolMemberReport, PoolReportPool } from '@morphic/db/pool-report';
import { fmtCompact, fmtNum, fmtPct, fmtTime, tdClass, thClass } from './pool-ui';

export function SettingsReadonly({ en, pool }: { en: boolean; pool: PoolReportPool }) {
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

export function FlagBadges({ member, en }: { member: PoolMemberReport; en: boolean }) {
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

export function PoolMembersTable({ pool, en }: { pool: PoolReportPool; en: boolean }) {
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

export function PoolTotals({ pool, en }: { pool: PoolReportPool; en: boolean }) {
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

export function PoolRecentRequests({ pool, en }: { pool: PoolReportPool; en: boolean }) {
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
