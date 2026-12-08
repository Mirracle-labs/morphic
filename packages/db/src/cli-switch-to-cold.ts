import dns from 'node:dns';
import fs from 'node:fs';
import readline from 'node:readline';
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { config } from 'dotenv';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { createDbHandle, getConnectionString, getFallbackConnectionString, sanitizeErrorForLog } from './index.ts';
import { safeHostLabel } from './parity.ts';
import { readFreshness, type FreshnessSnapshot } from './sync.ts';
import { startAudit, type AuditHandle } from './audit-report.ts';
import { mirrorSourceId, openPg, warnCleanup } from './mirror-shared.ts';
import { cloneDatabase, waitUntilMatch, type TableCompare } from './db-clone.ts';
import {
  assertLogicalWal,
  checkMirrorStatus,
  createSlot,
  createSubscription,
  detachSubscription,
  dropOrphanSyncSlots,
  dropSlotIfExists,
  ensurePublication,
  type MirrorStatus,
} from './mirror-replication.ts';

try {
  dns.setDefaultResultOrder('ipv4first');
  setDefaultAutoSelectFamilyAttemptTimeout(3000);
} catch (err) {
  console.warn(`[db:switch-to-cold] IPv4-first network setting not applied: ${sanitizeErrorForLog(err)}`);
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootEnvPath = resolve(__dirname, '../../../.env');
if (fs.existsSync(rootEnvPath)) {
  config({ path: rootEnvPath });
}

const USAGE = `Usage: pnpm db:switch-to-cold [options]

Copies Local into the cold Neon database (DATABASE_URL_COLD) and moves the mirror to it.
Also needs DATABASE_URL, DATABASE_URL_FALLBACK and DATABASE_URL_FALLBACK_ADMIN.
Without --prepare: turn maintenance on and stop the API first.

Options:
  --prepare             Site stays live. Migrate cold and set up its replication; copy no data
  --dry-run             Copy into cold, verify, then roll back; the mirror is not moved
  --yes                 Skip interactive confirmation prompt (required without a TTY for a live switch)
  --skip-source-check   Do not compare Local with the active database (recorded in the audit report)
  -h, --help            Show this help (via pnpm: pnpm db:switch-to-cold -- --help)`;

const rawArgs = process.argv.slice(2);
const normalizedArgs = rawArgs[0] === '--' ? rawArgs.slice(1) : rawArgs;

let parsed;
try {
  parsed = parseArgs({
    args: normalizedArgs,
    strict: true,
    allowPositionals: false,
    options: {
      prepare: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      yes: { type: 'boolean', default: false },
      'skip-source-check': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
} catch (err) {
  console.error(`[db:switch-to-cold] ${err instanceof Error ? err.message : String(err)}`);
  console.error(USAGE);
  process.exit(1);
}

if (parsed.values.help) {
  console.log(USAGE);
  process.exit(0);
}

const prepare = parsed.values.prepare;
const dryRun = parsed.values['dry-run'];
const skipConfirm = parsed.values.yes;
const skipSourceCheck = parsed.values['skip-source-check'];

// --prepare writes to cold. Ignoring --dry-run here would write during what the operator thinks is a dry run.
if (prepare && (dryRun || skipSourceCheck)) {
  console.error('[db:switch-to-cold] ERROR: --prepare cannot be combined with --dry-run or --skip-source-check.');
  process.exit(1);
}

const NEXT_STEPS = `NEXT (manual):
1. HP .env: DATABASE_URL=<cold URL>, DATABASE_URL_COLD=<old active URL>
2. Vercel: DATABASE_URL=<cold URL>, redeploy (maintenance still on)
3. Start the API. Expect "[db-sync] ok kind=replication" in the log.
4. pnpm db:mirror-verify  -> must print Verdict: MATCH
5. Turn maintenance off. Every user must log in to the web again (sessions are not copied).`;

const CONNECT_POLL_MS = 2_000;
const CONNECT_TIMEOUT_MS = 60_000;

interface Urls {
  activeUrl: string;
  localUrl: string;
  adminUrl: string;
  coldUrl: string;
}

function askConfirmation(question: string, expected: string): Promise<boolean> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  return new Promise((done) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      rl.close();
      done(ok);
    };
    rl.on('close', () => finish(false));
    rl.question(question, (answer) => finish(answer.trim() === expected));
  });
}

/** Static guards only: no connection is opened here. */
function readUrls(): Urls {
  // getConnectionString() returns a placeholder when DATABASE_URL is unset, so check the variable itself.
  const activeUrl = process.env.DATABASE_URL?.trim() ? getConnectionString() : null;
  const localUrl = getFallbackConnectionString();
  const adminUrl = process.env.DATABASE_URL_FALLBACK_ADMIN?.trim();
  const coldUrl = process.env.DATABASE_URL_COLD?.trim();

  if (!activeUrl || !localUrl || !adminUrl || !coldUrl) {
    const missing = [
      activeUrl ? null : 'DATABASE_URL',
      localUrl ? null : 'DATABASE_URL_FALLBACK',
      adminUrl ? null : 'DATABASE_URL_FALLBACK_ADMIN',
      coldUrl ? null : 'DATABASE_URL_COLD',
    ].filter(Boolean);
    console.error(`[db:switch-to-cold] ERROR: not configured: ${missing.join(', ')}`);
    process.exit(1);
  }

  const active = mirrorSourceId(activeUrl);
  const local = mirrorSourceId(localUrl);
  const cold = mirrorSourceId(coldUrl);
  if (active === local || active === cold || local === cold) {
    console.error(
      '[db:switch-to-cold] ERROR: DATABASE_URL, DATABASE_URL_FALLBACK and DATABASE_URL_COLD must be three different databases.',
    );
    process.exit(1);
  }
  if (local !== mirrorSourceId(adminUrl)) {
    console.error(
      '[db:switch-to-cold] ERROR: DATABASE_URL_FALLBACK and DATABASE_URL_FALLBACK_ADMIN must be the same Local database.',
    );
    process.exit(1);
  }
  return { activeUrl, localUrl, adminUrl, coldUrl };
}

const formatStatus = (s: MirrorStatus): string =>
  `slot=${s.slotExists ? 'exists' : 'missing'} active=${s.active} lagBytes=${s.lagBytes ?? 'unknown'}`;

const rowCounts = (tables: TableCompare[]): Record<string, number> =>
  Object.fromEntries(tables.map((t) => [t.tableName, t.destinationRows]));

/** A failure to write the report is logged; the caller still throws the first error. */
function finishFailed(audit: AuditHandle, err: unknown, details: Record<string, unknown> = {}): void {
  try {
    audit.finish('failed', { ...details, error: err instanceof Error ? err.name : 'unknown' });
  } catch (auditErr) {
    warnCleanup('switch audit report')(auditErr);
  }
}

async function runPrepare({ activeUrl, coldUrl }: Urls): Promise<void> {
  console.log(`[db:switch-to-cold] preparing cold ${safeHostLabel(coldUrl)} (no data is copied)`);
  const audit = startAudit({
    operation: 'switch-to-cold-prepare',
    flags: { prepare: true },
    sourceUrl: activeUrl,
    destinationUrl: coldUrl,
  });
  try {
    const client = openPg(coldUrl);
    try {
      await migrate(drizzle(client), { migrationsFolder: resolve(__dirname, '../drizzle') });
      console.log('[db:switch-to-cold] migrations applied to cold');
    } finally {
      await client.end({ timeout: 5 }).catch(warnCleanup('prepare migration close'));
    }

    const cold = openPg(coldUrl);
    try {
      await assertLogicalWal(cold, 'cold');
      await ensurePublication(cold);
      await dropSlotIfExists(cold);
      await dropOrphanSyncSlots(cold);
    } finally {
      await cold.end({ timeout: 5 }).catch(warnCleanup('prepare cold close'));
    }

    const status = await checkMirrorStatus(activeUrl);
    console.log(`current mirror: ${formatStatus(status)}`);
    if (!status.active) {
      console.error('[db:switch-to-cold] FAILED: cold is prepared, but the current mirror is not active=true.');
      audit.finish('failed', { error: 'mirror-not-active', mirrorActive: false });
      process.exitCode = 1;
      return;
    }
    audit.finish('succeeded', { mirrorActive: true, lagBytes: status.lagBytes });
    console.log(`[db:switch-to-cold] cold is ready. Audit report: ${audit.file}`);
  } catch (err) {
    finishFailed(audit, err);
    throw err;
  }
}

/** Returns false after printing why Local cannot be trusted as the source. */
async function checkSource(activeUrl: string, localUrl: string): Promise<boolean> {
  // Probed on its own so that "active is down" is not confused with a comparison error.
  const probe = openPg(activeUrl);
  try {
    await probe`select 1`;
  } catch (err) {
    console.error(`[db:switch-to-cold] ERROR: the active database is unreachable: ${sanitizeErrorForLog(err)}`);
    console.error(
      '[db:switch-to-cold] --skip-source-check skips this comparison. Using it is recorded in the audit report.',
    );
    return false;
  } finally {
    await probe.end({ timeout: 5 }).catch(warnCleanup('switch source probe close'));
  }

  console.log('[db:switch-to-cold] comparing the active database with Local...');
  const result = await waitUntilMatch(activeUrl, localUrl);
  if (result.matches) return true;
  for (const t of result.tables) {
    if (!t.matches) console.error(`${t.tableName.padEnd(22)} source=${t.sourceRows} mirror=${t.destinationRows} DIFF`);
  }
  if (!result.ledgerMatches) console.error('ledger DIFF');
  console.error(
    '[db:switch-to-cold] ERROR: Local is not an exact copy yet: is the API stopped and maintenance on?',
  );
  return false;
}

async function readColdAndLocalFreshness(
  coldUrl: string,
  localUrl: string,
): Promise<{ cold: FreshnessSnapshot; local: FreshnessSnapshot }> {
  const coldH = createDbHandle(coldUrl);
  try {
    const localH = createDbHandle(localUrl);
    try {
      // Local first: rows committed between the two reads can only make the guard stricter.
      const local = await readFreshness(localH);
      const cold = await readFreshness(coldH);
      return { cold, local };
    } finally {
      await localH.close().catch(warnCleanup('switch local handle close'));
    }
  } finally {
    await coldH.close().catch(warnCleanup('switch cold handle close'));
  }
}

async function moveMirror({ activeUrl, adminUrl, coldUrl }: Urls, cold: ReturnType<typeof openPg>, warnings: string[]): Promise<void> {
  const admin = openPg(adminUrl);
  try {
    await detachSubscription(admin);

    const oldActive = openPg(activeUrl);
    try {
      await dropSlotIfExists(oldActive);
      await dropOrphanSyncSlots(oldActive);
    } catch (err) {
      const warning = 'old slot not dropped; Neon removes it after ~40 h';
      console.warn(`[db:switch-to-cold] WARNING: ${warning} (${sanitizeErrorForLog(err)})`);
      warnings.push(warning);
    } finally {
      await oldActive.end({ timeout: 5 }).catch(warnCleanup('switch old active close'));
    }

    await ensurePublication(cold);
    await dropSlotIfExists(cold);
    await dropOrphanSyncSlots(cold);
    await createSlot(cold);
    await createSubscription(admin, coldUrl, false);
    console.log('[db:switch-to-cold] mirror moved to cold');
  } finally {
    await admin.end({ timeout: 5 }).catch(warnCleanup('switch admin close'));
  }
}

/** Does not fail the run: the data and the mirror have already moved by the time this is called. */
async function waitForSubscriber(coldUrl: string, warnings: string[]): Promise<void> {
  const deadline = Date.now() + CONNECT_TIMEOUT_MS;
  while (true) {
    try {
      if ((await checkMirrorStatus(coldUrl)).active === true) {
        console.log('[db:switch-to-cold] subscription is connected to cold');
        return;
      }
    } catch (err) {
      console.warn(`[db:switch-to-cold] mirror status check failed, retrying: ${sanitizeErrorForLog(err)}`);
    }
    if (Date.now() >= deadline) break;
    await new Promise((done) => setTimeout(done, CONNECT_POLL_MS));
  }
  const warning = 'subscription created but not connected yet; check pnpm db:mirror-verify after the swap';
  console.warn(`[db:switch-to-cold] WARNING: ${warning}`);
  warnings.push(warning);
}

async function runSwitch(urls: Urls): Promise<void> {
  const { activeUrl, localUrl, coldUrl } = urls;

  if (skipSourceCheck) {
    console.warn('[db:switch-to-cold] WARNING: --skip-source-check: Local was not compared with the active database.');
  } else if (!(await checkSource(activeUrl, localUrl))) {
    process.exitCode = 1;
    return;
  }

  const freshness = await readColdAndLocalFreshness(coldUrl, localUrl);
  if (
    freshness.cold.ledgerLatestMs > freshness.local.ledgerLatestMs ||
    freshness.cold.usageLatestMs > freshness.local.usageLatestMs
  ) {
    console.error(
      '[db:switch-to-cold] ERROR: cold database has newer money/usage rows than Local; it may be the live database',
    );
    process.exitCode = 1;
    return;
  }

  const cold = openPg(coldUrl);
  try {
    await assertLogicalWal(cold, 'cold');

    if (!dryRun && !skipConfirm) {
      const expected = new URL(coldUrl).hostname;
      console.log(
        `This REPLACES all data on cold ${safeHostLabel(coldUrl)} with Local ${safeHostLabel(localUrl)} and moves the mirror to it.`,
      );
      const confirmed = await askConfirmation(`Type the cold host (${expected}) to proceed: `, expected);
      if (!confirmed) {
        console.error('[db:switch-to-cold] Aborted: the typed host does not match. Nothing changed.');
        process.exitCode = 1;
        return;
      }
    }

    const audit = startAudit({
      operation: 'switch-to-cold',
      flags: { dryRun, skipSourceCheck },
      sourceUrl: localUrl,
      destinationUrl: coldUrl,
    });
    const warnings: string[] = [];
    try {
      const report = await cloneDatabase({
        sourceUrl: localUrl,
        destinationUrl: coldUrl,
        dryRun,
        log: console.log,
      });
      const details = {
        tables: rowCounts(report.tables),
        ledgerMatches: report.ledgerMatches,
        committed: report.committed,
      };

      if (dryRun) {
        for (const t of report.tables) {
          console.log(
            `${t.tableName.padEnd(22)} local=${t.sourceRows} cold=${t.destinationRows} ${t.matches ? 'MATCH' : 'DIFF'}`,
          );
        }
        console.log(`ledger ${report.ledgerMatches ? 'MATCH' : 'DIFF'}`);
        audit.finish('succeeded', details);
        console.log(`dry run: cold was rolled back, the mirror was not moved. Audit report: ${audit.file}`);
        return;
      }

      await moveMirror(urls, cold, warnings);
      await waitForSubscriber(coldUrl, warnings);
      console.log(NEXT_STEPS);
      audit.finish('succeeded', { ...details, warnings });
      console.log(`Audit report: ${audit.file}`);
    } catch (err) {
      finishFailed(audit, err, { warnings });
      throw err;
    }
  } finally {
    await cold.end({ timeout: 5 }).catch(warnCleanup('switch cold close'));
  }
}

async function main(): Promise<void> {
  const urls = readUrls();

  if (prepare) {
    await runPrepare(urls);
    return;
  }
  if (!dryRun && !skipConfirm && !process.stdin.isTTY) {
    console.error('[db:switch-to-cold] ERROR: A live switch without a TTY requires --yes (or use --dry-run).');
    process.exit(1);
  }
  await runSwitch(urls);
}

main().catch((err) => {
  console.error(`[db:switch-to-cold] FAILED: ${sanitizeErrorForLog(err, 800)}`);
  process.exit(1);
});
