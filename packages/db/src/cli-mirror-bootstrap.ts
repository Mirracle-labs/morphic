import dns from 'node:dns';
import fs from 'node:fs';
import readline from 'node:readline';
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { config } from 'dotenv';
import { createDbHandle, getConnectionString, getFallbackConnectionString, sanitizeErrorForLog } from './index.ts';
import { safeHostLabel } from './parity.ts';
import { assertPrimaryNotBehind, PrimaryBehindError } from './sync.ts';
import { startAudit } from './audit-report.ts';
import {
  ALL_TABLE_NAMES,
  assertMinVersion,
  assertSameMigrations,
  assertTableCoverage,
  mirrorSourceId,
  openPg,
  q,
  warnCleanup,
} from './mirror-shared.ts';
import { waitUntilMatch } from './db-clone.ts';
import {
  assertLogicalWal,
  createSlot,
  createSubscription,
  detachSubscription,
  dropOrphanSyncSlots,
  dropSlotIfExists,
  ensurePublication,
  waitForInitialSync,
} from './mirror-replication.ts';

try {
  dns.setDefaultResultOrder('ipv4first');
  setDefaultAutoSelectFamilyAttemptTimeout(3000);
} catch (err) {
  console.warn(`[db:mirror-bootstrap] IPv4-first network setting not applied: ${sanitizeErrorForLog(err)}`);
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootEnvPath = resolve(__dirname, '../../../.env');
if (fs.existsSync(rootEnvPath)) {
  config({ path: rootEnvPath });
}

const USAGE = `Usage: pnpm db:mirror-bootstrap [options]

Empties Local and rebuilds the replication mirror from the active database (DATABASE_URL).
Use it for the first setup, after Local was offline more than ~40 hours, after a Neon branch
restore, or to roll back a switch. Needs DATABASE_URL_FALLBACK and DATABASE_URL_FALLBACK_ADMIN.

Options:
  --dry-run        Run the checks only; change nothing
  --yes            Skip interactive confirmation prompt (required without a TTY)
  --allow-behind   Continue even when the active database looks older than Local
  -h, --help       Show this help (via pnpm: pnpm db:mirror-bootstrap -- --help)`;

const rawArgs = process.argv.slice(2);
const normalizedArgs = rawArgs[0] === '--' ? rawArgs.slice(1) : rawArgs;

let parsed;
try {
  parsed = parseArgs({
    args: normalizedArgs,
    strict: true,
    allowPositionals: false,
    options: {
      'dry-run': { type: 'boolean', default: false },
      yes: { type: 'boolean', default: false },
      'allow-behind': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
} catch (err) {
  console.error(`[db:mirror-bootstrap] ${err instanceof Error ? err.message : String(err)}`);
  console.error(USAGE);
  process.exit(1);
}

if (parsed.values.help) {
  console.log(USAGE);
  process.exit(0);
}

const dryRun = parsed.values['dry-run'];
const skipConfirm = parsed.values.yes;
const allowBehind = parsed.values['allow-behind'];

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

async function assertActiveNotBehind(activeUrl: string, localUrl: string): Promise<void> {
  const activeHandle = createDbHandle(activeUrl);
  try {
    const localHandle = createDbHandle(localUrl);
    try {
      await assertPrimaryNotBehind(activeHandle, localHandle);
    } finally {
      await localHandle.close().catch(warnCleanup('bootstrap local handle close'));
    }
  } finally {
    await activeHandle.close().catch(warnCleanup('bootstrap active handle close'));
  }
}

async function main(): Promise<void> {
  // getConnectionString() returns a placeholder when DATABASE_URL is unset, so check the variable itself.
  const activeUrl = process.env.DATABASE_URL?.trim() ? getConnectionString() : null;
  const localUrl = getFallbackConnectionString();
  const adminUrl = process.env.DATABASE_URL_FALLBACK_ADMIN?.trim();

  if (!activeUrl || !localUrl || !adminUrl) {
    const missing = [
      activeUrl ? null : 'DATABASE_URL',
      localUrl ? null : 'DATABASE_URL_FALLBACK',
      adminUrl ? null : 'DATABASE_URL_FALLBACK_ADMIN',
    ].filter(Boolean);
    console.error(`[db:mirror-bootstrap] ERROR: not configured: ${missing.join(', ')}`);
    process.exit(1);
  }
  if (mirrorSourceId(localUrl) !== mirrorSourceId(adminUrl)) {
    console.error(
      '[db:mirror-bootstrap] ERROR: DATABASE_URL_FALLBACK and DATABASE_URL_FALLBACK_ADMIN must be the same Local database.',
    );
    process.exit(1);
  }
  if (mirrorSourceId(activeUrl) === mirrorSourceId(localUrl)) {
    console.error('[db:mirror-bootstrap] ERROR: DATABASE_URL and DATABASE_URL_FALLBACK are the same database.');
    process.exit(1);
  }
  if (!dryRun && !skipConfirm && !process.stdin.isTTY) {
    console.error('[db:mirror-bootstrap] ERROR: A live run without a TTY requires --yes (or use --dry-run).');
    process.exit(1);
  }

  if (!allowBehind) {
    try {
      await assertActiveNotBehind(activeUrl, localUrl);
    } catch (err) {
      if (!(err instanceof PrimaryBehindError)) throw err;
      console.error('[db:mirror-bootstrap] ERROR: the active database looks older than Local. Nothing changed.');
      for (const reason of err.reasons) console.error(`  - ${reason}`);
      process.exitCode = 1;
      return;
    }
  }

  const source = openPg(activeUrl);
  const admin = openPg(adminUrl);
  try {
    await assertLogicalWal(source, 'active');
    await assertMinVersion(admin, 'local', 130000);
    await assertTableCoverage(source, 'active');
    await assertTableCoverage(admin, 'local');
    await assertSameMigrations(source, admin);

    const localHost = safeHostLabel(localUrl);
    console.log(
      `This EMPTIES all 26 tables on Local ${localHost} and re-copies 22 of them from ${safeHostLabel(activeUrl)}.`,
    );

    if (dryRun) {
      console.log('dry run: checks passed, nothing changed');
      return;
    }

    if (!skipConfirm) {
      const expected = new URL(localUrl).hostname;
      const confirmed = await askConfirmation(`Type the Local host (${expected}) to proceed: `, expected);
      if (!confirmed) {
        console.error('[db:mirror-bootstrap] Aborted: the typed host does not match. Nothing changed.');
        process.exitCode = 1;
        return;
      }
    }

    const audit = startAudit({
      operation: 'mirror-bootstrap',
      flags: { allowBehind },
      sourceUrl: activeUrl,
      destinationUrl: localUrl,
    });
    try {
      await detachSubscription(admin);
      await dropSlotIfExists(source);
      await dropOrphanSyncSlots(source);
      await ensurePublication(source);
      // Before the TRUNCATE, so Local is never emptied when Neon refuses the slot.
      await createSlot(source);
      await admin.unsafe(`TRUNCATE ${ALL_TABLE_NAMES.map((n) => `public.${q(n)}`).join(', ')}`);
      await createSubscription(admin, activeUrl, true);
      console.log('[db:mirror-bootstrap] subscription created; waiting for the initial copy...');
      await waitForInitialSync(admin);

      console.log('[db:mirror-bootstrap] initial copy done; comparing both databases...');
      const result = await waitUntilMatch(activeUrl, localUrl);
      if (!result.matches) {
        for (const t of result.tables) {
          if (!t.matches) {
            console.error(`${t.tableName.padEnd(22)} source=${t.sourceRows} mirror=${t.destinationRows} DIFF`);
          }
        }
        if (!result.ledgerMatches) console.error('ledger DIFF');
        throw new Error('initial copy finished but databases differ; is the API stopped?');
      }

      audit.finish('succeeded', {
        tables: Object.fromEntries(result.tables.map((t) => [t.tableName, t.destinationRows])),
      });
      console.log(`[db:mirror-bootstrap] done: Local matches the active database. Audit report: ${audit.file}`);
    } catch (err) {
      try {
        audit.finish('failed', { error: err instanceof Error ? err.name : 'unknown' });
      } catch (auditErr) {
        warnCleanup('bootstrap audit report')(auditErr);
      }
      throw err;
    }
  } finally {
    await Promise.all([
      source.end({ timeout: 5 }).catch(warnCleanup('bootstrap source close')),
      admin.end({ timeout: 5 }).catch(warnCleanup('bootstrap admin close')),
    ]);
  }
}

main().catch((err) => {
  console.error(`[db:mirror-bootstrap] FAILED: ${sanitizeErrorForLog(err, 800)}`);
  process.exit(1);
});
