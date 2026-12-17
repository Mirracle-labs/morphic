import fs from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { config } from 'dotenv';
import { loadPoolReport } from './pool-report-db.ts';
import type { PoolReport, PoolUsageDetailComputed } from './pool-report.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootEnvPath = resolve(__dirname, '../../../.env');
if (fs.existsSync(rootEnvPath)) {
  config({ path: rootEnvPath });
}

const USAGE = `Usage: pnpm db:pool-report [options]

Read-only pool report for operations and pricing reviews.

Options:
  --days N   Usage window in days (positive whole number, default 7)
  --json     Output JSON instead of tables
  -h, --help Show this help`;

function fail(message: string): never {
  console.error(`${message}\n\n${USAGE}`);
  process.exit(1);
}

let parsed;
try {
  parsed = parseArgs({
    args: process.argv.slice(2),
    strict: true,
    allowPositionals: false,
    options: {
      days: { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
} catch (err) {
  fail(err instanceof Error ? err.message : 'Invalid arguments');
}

if (parsed.values.help) {
  console.log(USAGE);
  process.exit(0);
}

const rawDays = parsed.values.days ?? '7';
if (!/^\d+$/.test(rawDays) || Number(rawDays) < 1 || Number(rawDays) > 3650) {
  fail('--days must be a whole number between 1 and 3650.');
}
const days = Number(rawDays);

function fmt(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  return Number.isInteger(value) ? value.toLocaleString('en-US') : value.toLocaleString('en-US', { maximumFractionDigits: 4 });
}

function fmtPct(value: number | null | undefined): string {
  return value === null || value === undefined ? '—' : `${value.toFixed(2)}%`;
}

function flagsLabel(flags: {
  costAbovePoolPrice: boolean;
  costAboveFloor: boolean;
  costAboveCachedLimit: boolean;
  noCostSet: boolean;
}): string {
  const list: string[] = [];
  if (flags.costAbovePoolPrice) list.push('cost above pool price');
  if (flags.costAboveFloor) list.push('cost above floor');
  if (flags.costAboveCachedLimit) list.push('cached cost above limit');
  if (flags.noCostSet) list.push('no cost set');
  return list.length ? list.join(', ') : 'ok';
}

function table(headers: string[], rows: string[][]): string {
  const all = [headers, ...rows];
  const widths = headers.map((_, index) => Math.min(60, Math.max(...all.map((row) => (row[index] ?? '').length))));
  const line = (row: string[]) =>
    row
      .map((cell, index) => {
        const text = (cell ?? '').length > widths[index]! ? `${(cell ?? '').slice(0, widths[index]! - 1)}…` : (cell ?? '');
        return index === row.length - 1 ? text : text.padEnd(widths[index]!);
      })
      .join('  ');
  return [line(headers), widths.map((width) => '-'.repeat(width)).join('  '), ...rows.map(line)].join('\n');
}

function formatRecentRow(row: PoolUsageDetailComputed): string[] {
  return [
    row.createdAt.replace('T', ' ').slice(0, 19),
    row.userEmail ?? '—',
    row.servedModelPublicId ?? row.servedModelDisplayName ?? '—',
    fmt(row.promptTokens),
    fmt(row.completionTokens),
    fmt(row.chargeCredits),
    fmt(row.upstreamCostCredits),
    fmt(row.marginCredits),
    fmt(row.pinnedEquivalentCredits),
    row.status,
  ];
}

function printReport(report: PoolReport, windowDays: number): void {
  console.log(`Pool report — last ${windowDays} day(s), generated ${report.generatedAt}`);
  console.log(`Rates: idr_per_usd=${fmt(report.rates.idrPerUsd)} cost_fx_rate=${fmt(report.rates.costFxRate)}`);
  console.log(
    `Unbilled loss — all requests (status error, charge 0, upstream cost > 0): ${fmt(report.unbilled.count)} row(s), ${fmt(report.unbilled.upstreamCostCredits)} credits`,
  );
  if (report.pools.length === 0) {
    console.log('\nNo pools configured.');
    return;
  }
  for (const pool of report.pools) {
    console.log(`\n=== ${pool.settings.displayName} (${pool.settings.slug}) [${pool.settings.status}] ===`);
    console.log(`id=${pool.settings.id} sort=${pool.settings.sortOrder}`);
    console.log(
      `price: input ${fmt(pool.settings.inputCreditsPer1m)} credits/1M, output ${fmt(pool.settings.outputCreditsPer1m)} credits/1M, cached input ${
        pool.settings.cachedInputCreditsPer1m === null || pool.settings.cachedInputCreditsPer1m === undefined
          ? 'same as input'
          : `${fmt(pool.settings.cachedInputCreditsPer1m)} credits/1M`
      }`,
    );
    console.log(
      `margin floor: ${fmt(pool.settings.marginFloorBps)} bps (${pool.settings.floorEnabled ? 'enabled' : 'disabled'})`,
    );
    console.log(
      `routing: maxAttempts=${pool.settings.maxAttempts} stickyTtlSeconds=${pool.settings.stickyTtlSeconds} shareWindowMinutes=${pool.settings.shareWindowMinutes} shareMinSample=${pool.settings.shareMinSample}`,
    );
    console.log(`description: ${pool.settings.description ?? '—'}`);
    console.log(`description_id: ${pool.settings.descriptionId ?? '—'}`);

    console.log(`\nMembers (${pool.members.length}):`);
    if (pool.members.length === 0) {
      console.log('(none)');
    } else {
      console.log(
        table(
          [
            'Model',
            'Public ID',
            'Pinned in/out',
            'Pool in/out',
            'Cost in/out',
            'Cached price',
            'Cached cost',
            'Cached margin',
            'Margin in/out',
            'Weight',
            'Share cap',
            'Share',
            'Flags',
          ],
          pool.members.map((member) => [
            member.displayName,
            member.publicModelId,
            `${fmt(member.inputCreditsPer1m)}/${fmt(member.outputCreditsPer1m)}`,
            `${fmt(pool.settings.inputCreditsPer1m)}/${fmt(pool.settings.outputCreditsPer1m)}`,
            `${fmt(member.effectiveCostInputPer1m)}/${fmt(member.effectiveCostOutputPer1m)}`,
            fmt(pool.settings.cachedInputCreditsPer1m ?? pool.settings.inputCreditsPer1m),
            fmt(member.effectiveCostCachedInputPer1m),
            `${fmt(member.marginCachedInputCredits)} (${fmtPct(member.marginCachedInputPct)})`,
            `${fmt(member.marginInputCredits)}/${fmt(member.marginOutputCredits)} (${fmtPct(member.marginInputPct)}/${fmtPct(member.marginOutputPct)})`,
            fmt(member.poolWeight),
            member.poolMaxShareBps === null ? '—' : fmtPct(member.poolMaxShareBps / 100),
            fmtPct(member.usage.sharePct),
            flagsLabel(member.flags),
          ]),
        ),
      );
    }

    console.log(`\nUsage totals (last ${windowDays} day(s)):`);
    console.log(
      table(
        ['Requests', 'Prompt', 'Completion', 'Revenue', 'Upstream cost', 'Unknown cost rows', 'Margin', 'Margin %', 'Pinned equiv'],
        [
          [
            fmt(pool.totals.requests),
            fmt(pool.totals.promptTokens),
            fmt(pool.totals.completionTokens),
            fmt(pool.totals.revenueCredits),
            fmt(pool.totals.upstreamCostCredits),
            fmt(pool.totals.unknownCostRequests),
            fmt(pool.totals.marginCredits),
            fmtPct(pool.totals.marginPct),
            fmt(pool.totals.pinnedEquivalentCredits),
          ],
        ],
      ),
    );
    console.log(
      `Unbilled loss for this pool (status error, charge 0, upstream cost > 0): ${fmt(pool.unbilled.count)} row(s), ${fmt(pool.unbilled.upstreamCostCredits)} credits`,
    );
    if (pool.members.length > 0) {
      console.log('Per member usage:');
      console.log(
        table(
          ['Model', 'Requests', 'Revenue', 'Upstream cost', 'Unknown cost rows', 'Margin', 'Margin %', 'Share'],
          pool.members.map((member) => [
            member.displayName,
            fmt(member.usage.requests),
            fmt(member.usage.revenueCredits),
            fmt(member.usage.upstreamCostCredits),
            fmt(member.usage.unknownCostRequests),
            fmt(member.usage.marginCredits),
            fmtPct(member.usage.marginPct),
            fmtPct(member.usage.sharePct),
          ]),
        ),
      );
    }

    console.log(`\nRecent requests (last ${pool.recentRequests.length}):`);
    if (pool.recentRequests.length === 0) {
      console.log('(none)');
    } else {
      console.log(
        table(
          [
            'Time (UTC)',
            'User',
            'Served model',
            'Prompt',
            'Completion',
            'Charge',
            'Upstream cost',
            'Margin',
            'Pinned equiv',
            'Status',
          ],
          pool.recentRequests.map(formatRecentRow),
        ),
      );
    }
  }
}

const report = await loadPoolReport({
  since: new Date(Date.now() - days * 86_400_000),
  days,
});

if (parsed.values.json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  printReport(report, days);
}
