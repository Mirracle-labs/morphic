import dns from 'node:dns';
import fs from 'node:fs';
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { config } from 'dotenv';
import { getConnectionString, getFallbackConnectionString, sanitizeErrorForLog } from './index.ts';
import { compareDatabases } from './db-clone.ts';
import { checkMirrorStatus } from './mirror-replication.ts';

try {
  dns.setDefaultResultOrder('ipv4first');
  setDefaultAutoSelectFamilyAttemptTimeout(3000);
} catch (err) {
  console.warn(`[db:mirror-verify] IPv4-first network setting not applied: ${sanitizeErrorForLog(err)}`);
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootEnvPath = resolve(__dirname, '../../../.env');
if (fs.existsSync(rootEnvPath)) {
  config({ path: rootEnvPath });
}

const USAGE = `Usage: pnpm db:mirror-verify [options]

Checks the mirror slot on the active database (DATABASE_URL) and compares it with Local
(DATABASE_URL_FALLBACK). Read-only.

Options:
  --json         Output JSON report
  -h, --help     Show this help (via pnpm: pnpm db:mirror-verify -- --help)`;

const DELAY_NOTE =
  'Note: while the API is running, DIFF on busy tables can be replication delay. Re-run, or stop the API for an exact check.';

const rawArgs = process.argv.slice(2);
const normalizedArgs = rawArgs[0] === '--' ? rawArgs.slice(1) : rawArgs;

let parsed;
try {
  parsed = parseArgs({
    args: normalizedArgs,
    strict: true,
    allowPositionals: false,
    options: {
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
} catch (err) {
  console.error(`[db:mirror-verify] ${err instanceof Error ? err.message : String(err)}`);
  console.error(USAGE);
  process.exit(1);
}

if (parsed.values.help) {
  console.log(USAGE);
  process.exit(0);
}

const jsonMode = parsed.values.json;

async function main(): Promise<void> {
  const localUrl = getFallbackConnectionString();
  if (!localUrl) {
    console.error('DATABASE_URL_FALLBACK is not configured');
    process.exit(1);
  }
  const activeUrl = getConnectionString();

  const status = await checkMirrorStatus(activeUrl);
  if (!jsonMode) {
    console.log(
      `slot=${status.slotExists ? 'exists' : 'missing'} active=${status.active} lagBytes=${status.lagBytes ?? 'unknown'}`,
    );
  }

  const result = await compareDatabases(activeUrl, localUrl);
  const verdict = result.matches ? 'MATCH' : 'DIFFERENT';

  if (jsonMode) {
    console.log(
      JSON.stringify(
        { status, tables: result.tables, ledgerMatches: result.ledgerMatches, verdict, note: DELAY_NOTE },
        null,
        2,
      ),
    );
  } else {
    for (const t of result.tables) {
      console.log(
        `${t.tableName.padEnd(22)} source=${t.sourceRows} mirror=${t.destinationRows} ${t.matches ? 'MATCH' : 'DIFF'}`,
      );
    }
    console.log(`ledger ${result.ledgerMatches ? 'MATCH' : 'DIFF'}`);
    console.log(DELAY_NOTE);
    console.log(`Verdict: ${verdict}`);
  }

  // The tables can match while the slot is broken, so the exit code needs its own explanation.
  const problems: string[] = [];
  if (!status.slotExists) problems.push('slot is missing');
  else if (!status.active) problems.push('slot is inactive');
  if (status.lagBytes === null) problems.push('lagBytes is unknown');
  if (!result.matches) problems.push('databases are different');
  if (problems.length > 0) {
    console.error(`[db:mirror-verify] FAILED: ${problems.join('; ')}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`[db:mirror-verify] FAILED: ${sanitizeErrorForLog(err, 800)}`);
  process.exit(1);
});
