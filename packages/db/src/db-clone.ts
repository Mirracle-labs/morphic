import { pipeline } from 'node:stream/promises';
import type { Sql } from 'postgres';
import {
  ALL_TABLE_NAMES,
  MIRROR_TABLES,
  warnCleanup,
  MirrorBlockedError,
  assertSameMigrations,
  assertTableCoverage,
  hashTable,
  ledgerFingerprint,
  mirrorSourceId,
  openPg,
  q,
  setStableOutput,
} from './mirror-shared.ts';

export async function copyTable(src: Sql, dst: Sql, t: (typeof MIRROR_TABLES)[number]): Promise<void> {
  const cols = t.columns.map(q).join(', ');
  const reader = await src.unsafe(`COPY public.${q(t.name)} (${cols}) TO STDOUT`).readable();
  const writer = await dst.unsafe(`COPY public.${q(t.name)} (${cols}) FROM STDIN`).writable();
  await pipeline(reader, writer);
  // CopyDone can end a backpressured stream without another read to resume the source socket.
  (reader as typeof reader & { _read(size: number): void })._read(0);
}

export interface TableCompare {
  tableName: string;
  sourceRows: number;
  destinationRows: number;
  matches: boolean;
}

export interface CloneReport {
  tables: TableCompare[];
  ledgerMatches: boolean;
  committed: boolean;
}

export interface CloneOptions {
  sourceUrl: string;
  destinationUrl: string;
  dryRun?: boolean;
  log?: (line: string) => void;
}

/**
 * Replaces every row of the destination with the source's 22 mirrored tables and empties the 4 excluded ones,
 * in one destination transaction. Any failure or mismatch rolls back and leaves the destination untouched.
 */
export async function cloneDatabase(o: CloneOptions): Promise<CloneReport> {
  if (mirrorSourceId(o.sourceUrl) === mirrorSourceId(o.destinationUrl)) {
    throw new Error('[db-clone] source and destination are the same database');
  }
  const log = o.log ?? (() => {});
  const src = openPg(o.sourceUrl);
  const dst = openPg(o.destinationUrl);
  let srcOpen = false;
  let dstOpen = false;
  try {
    await assertTableCoverage(src, 'source');
    await assertTableCoverage(dst, 'destination');
    await assertSameMigrations(src, dst);

    await src`begin isolation level repeatable read read only`;
    srcOpen = true;
    await setStableOutput(src);

    await dst`begin`;
    dstOpen = true;
    await setStableOutput(dst);
    // No CASCADE: a table missing from this list must fail loudly, never be wiped silently.
    await dst.unsafe(`TRUNCATE ${ALL_TABLE_NAMES.map((n) => `public.${q(n)}`).join(', ')}`);

    for (const t of MIRROR_TABLES) {
      await copyTable(src, dst, t);
      log(`[db-clone] copied ${t.name}`);
    }

    const tables: TableCompare[] = [];
    for (const t of MIRROR_TABLES) {
      const a = await hashTable(src, t);
      const b = await hashTable(dst, t);
      tables.push({ tableName: t.name, sourceRows: a.rows, destinationRows: b.rows, matches: a.rows === b.rows && a.hash === b.hash });
    }
    const ledgerMatches = (await ledgerFingerprint(src)) === (await ledgerFingerprint(dst));
    const bad = tables.filter((t) => !t.matches);
    if (bad.length > 0 || !ledgerMatches) {
      throw new MirrorBlockedError(
        'clone-verify-failed',
        `tables=${bad.map((t) => t.tableName).join(',') || '-'} ledgerMatches=${ledgerMatches}`,
      );
    }

    if (o.dryRun) {
      await dst`rollback`;
    } else {
      await dst`commit`;
    }
    dstOpen = false;
    await src`commit`;
    srcOpen = false;
    return { tables, ledgerMatches, committed: !o.dryRun };
  } catch (err) {
    if (dstOpen) await dst`rollback`.catch(warnCleanup('clone destination rollback'));
    if (srcOpen) await src`rollback`.catch(warnCleanup('clone source rollback'));
    throw err;
  } finally {
    await Promise.all([
      src.end({ timeout: 5 }).catch(warnCleanup('clone source close')),
      dst.end({ timeout: 5 }).catch(warnCleanup('clone destination close')),
    ]);
  }
}

/** Read-only comparison of the 22 mirrored tables. Each side is read from one consistent snapshot. */
export async function compareDatabases(aUrl: string, bUrl: string): Promise<{ matches: boolean; tables: TableCompare[]; ledgerMatches: boolean }> {
  const a = openPg(aUrl);
  const b = openPg(bUrl);
  try {
    await assertTableCoverage(a, 'a');
    await assertTableCoverage(b, 'b');
    await a`begin isolation level repeatable read read only`;
    await b`begin isolation level repeatable read read only`;
    await setStableOutput(a);
    await setStableOutput(b);
    const tables: TableCompare[] = [];
    for (const t of MIRROR_TABLES) {
      const x = await hashTable(a, t);
      const y = await hashTable(b, t);
      tables.push({ tableName: t.name, sourceRows: x.rows, destinationRows: y.rows, matches: x.rows === y.rows && x.hash === y.hash });
    }
    const ledgerMatches = (await ledgerFingerprint(a)) === (await ledgerFingerprint(b));
    await a`commit`;
    await b`commit`;
    return { matches: tables.every((t) => t.matches) && ledgerMatches, tables, ledgerMatches };
  } finally {
    await Promise.all([
      a.end({ timeout: 5 }).catch(warnCleanup('compare close a')),
      b.end({ timeout: 5 }).catch(warnCleanup('compare close b')),
    ]);
  }
}

/** Replication is asynchronous: retry until both sides match or attempts run out. */
export async function waitUntilMatch(
  aUrl: string,
  bUrl: string,
  opts: { attempts?: number; delayMs?: number } = {},
): Promise<{ matches: boolean; tables: TableCompare[]; ledgerMatches: boolean }> {
  const attempts = opts.attempts ?? 12;
  const delayMs = opts.delayMs ?? 5000;
  let last = await compareDatabases(aUrl, bUrl);
  for (let i = 1; i < attempts && !last.matches; i++) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    last = await compareDatabases(aUrl, bUrl);
  }
  return last;
}
