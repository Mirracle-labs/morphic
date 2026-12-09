import { getTableColumns } from 'drizzle-orm';
import postgres, { type Sql } from 'postgres';
import { sanitizeErrorForLog } from './index.ts';
import { SYNC_PLAN } from './sync-plan.ts';

/** For cleanup after a first error: the cleanup failure is logged, the first error is still thrown by the caller. */
export const warnCleanup =
  (what: string) =>
  (err: unknown): void => {
    console.warn(`[db-mirror] cleanup failed (${what}): ${sanitizeErrorForLog(err)}`);
  };

/** Name of the publication, the replication slot and the subscription. */
export const MIRROR_NAME = 'morphic_mirror';

/** Never replicated, never copied, always emptied on a clone destination. */
export const MIRROR_EXCLUDED_TABLES: readonly string[] = ['request_logs', 'sessions', 'verifications', 'job_leases'];

export class MirrorBlockedError extends Error {
  readonly reason: string;

  constructor(reason: string, detail?: string) {
    super(`[db-mirror] blocked reason=${reason}${detail ? ` ${detail}` : ''}`);
    this.name = 'MirrorBlockedError';
    this.reason = reason;
  }
}

export interface MirrorTable {
  name: string;
  pkColumn: string;
  /** SQL column names in schema declaration order. Same order on every database. */
  columns: string[];
}

/** All 26 tables, FK order. */
export const ALL_TABLE_NAMES: readonly string[] = SYNC_PLAN.map((s) => s.tableName);

/** The 22 mirrored tables, FK order. */
export const MIRROR_TABLES: readonly MirrorTable[] = SYNC_PLAN.filter(
  (spec) => !MIRROR_EXCLUDED_TABLES.includes(spec.tableName),
).map((spec) => ({
  name: spec.tableName,
  pkColumn: spec.pkCol.name,
  columns: Object.values(getTableColumns(spec.table)).map((c) => c.name),
}));

// A typo in MIRROR_EXCLUDED_TABLES would silently mirror a table we meant to skip.
for (const t of MIRROR_EXCLUDED_TABLES) {
  if (!ALL_TABLE_NAMES.includes(t)) throw new Error(`[db-mirror] excluded table ${t} is not in SYNC_PLAN`);
}
if (MIRROR_TABLES.length !== ALL_TABLE_NAMES.length - MIRROR_EXCLUDED_TABLES.length) {
  throw new Error('[db-mirror] MIRROR_TABLES size does not match SYNC_PLAN minus excluded tables');
}

export const q = (ident: string): string => `"${ident.replace(/"/g, '""')}"`;

/** Replication and bulk COPY must use Neon's direct endpoint, not the pooler. Used as-is for the libpq subscription conninfo. */
export function directNeonUrl(url: string): string {
  const u = new URL(url);
  u.hostname = u.hostname.replace('-pooler.', '.');
  return u.toString();
}

/**
 * URL for postgres-js. postgres-js 3.4.9 sends unknown URL params (channel_binding) to the server as settings and
 * cannot do SCRAM-SHA-256-PLUS, so channel_binding is removed. Its sslmode=require skips certificate checks
 * (rejectUnauthorized=false), so Neon hosts get verify-full to keep man-in-the-middle protection.
 */
export function pgJsUrl(url: string): string {
  const u = new URL(directNeonUrl(url));
  u.searchParams.delete('channel_binding');
  if (u.hostname.endsWith('.neon.tech')) u.searchParams.set('sslmode', 'verify-full');
  return u.toString();
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** Identity of a database that survives pooler/direct and localhost/127.0.0.1 differences. Never contains credentials. */
export function mirrorSourceId(url: string): string {
  const u = new URL(url);
  const raw = u.hostname.toLowerCase();
  const host = LOOPBACK_HOSTS.has(raw) ? '127.0.0.1' : raw.replace('-pooler.', '.');
  return `${host}:${u.port || '5432'}${u.pathname}`;
}

/** max: 1 is required: postgres-js only allows raw BEGIN/COMMIT on a single-connection pool. */
export function openPg(url: string): Sql {
  return postgres(pgJsUrl(url), {
    max: 1,
    connect_timeout: 15,
    idle_timeout: 0,
    onnotice: () => {},
  });
}

/** Call inside a transaction. Makes text output identical on Local and Neon. */
export async function setStableOutput(sql: Sql): Promise<void> {
  await sql`set local timezone = 'UTC'`;
  await sql`set local datestyle = 'ISO, YMD'`;
  await sql`set local intervalstyle = 'postgres'`;
  await sql`set local bytea_output = 'hex'`;
}

export async function assertMinVersion(sql: Sql, label: string, minVersionNum: number): Promise<void> {
  const [row] = await sql<{ v: string }[]>`select current_setting('server_version_num') as v`;
  if (!row) throw new Error(`[db-mirror] ${label}: server_version_num returned no row`);
  if (Number(row.v) < minVersionNum) {
    throw new MirrorBlockedError('postgres-too-old', `${label} server_version_num=${row?.v} needs >= ${minVersionNum}`);
  }
}

/** Every public table must be in SYNC_PLAN, or a TRUNCATE/COPY could silently skip it. */
export async function assertTableCoverage(sql: Sql, label: string): Promise<void> {
  const rows = await sql<{ t: string }[]>`select tablename as t from pg_tables where schemaname = 'public'`;
  const present = new Set(rows.map((r) => r.t));
  const known = new Set(ALL_TABLE_NAMES);
  const unknown = [...present].filter((t) => !known.has(t));
  const missing = [...known].filter((t) => !present.has(t));
  if (unknown.length > 0) {
    throw new MirrorBlockedError('unknown-table', `${label}: ${unknown.join(',')} is not in SYNC_PLAN`);
  }
  if (missing.length > 0) {
    throw new MirrorBlockedError('missing-table', `${label}: ${missing.join(',')} (run pnpm db:migrate on it)`);
  }
}

export async function assertSameMigrations(a: Sql, b: Sql): Promise<void> {
  const read = async (sql: Sql) => {
    // A missing drizzle.__drizzle_migrations table throws here, which is intended.
    const [row] = await sql<{ n: string; h: string | null }[]>`
      select count(*)::text as n,
             (select hash from drizzle.__drizzle_migrations order by created_at desc, id desc limit 1) as h
      from drizzle.__drizzle_migrations`;
    return `${row?.n}:${row?.h}`;
  };
  const [ma, mb] = [await read(a), await read(b)];
  if (ma !== mb) throw new MirrorBlockedError('migration-mismatch', `source=${ma} destination=${mb}`);
}

/** COLLATE "C" so Local and Neon order rows the same way. */
export async function hashTable(sql: Sql, t: MirrorTable): Promise<{ rows: number; hash: string }> {
  const cols = t.columns.map(q).join(', ');
  const pk = q(t.pkColumn);
  const text =
    `SELECT count(*)::text AS n, ` +
    `md5(coalesce(string_agg(md5(ROW(${cols})::text), ',' ORDER BY ${pk}::text COLLATE "C"), '')) AS h ` +
    `FROM public.${q(t.name)}`;
  const rows = await sql.unsafe<{ n: string; h: string }[]>(text);
  const r = rows[0];
  if (!r || r.n == null || r.h == null) throw new Error(`[db-mirror] hash of ${t.name} returned no row`);
  return { rows: Number(r.n), hash: r.h };
}

/** Hash of per-user (balance - sum(balance ledger)) differences. Equal on both sides = same money state. */
export async function ledgerFingerprint(sql: Sql): Promise<string> {
  const [row] = await sql<{ h: string }[]>`
    select md5(coalesce(string_agg(x.user_id || ':' || x.diff, ',' order by x.user_id collate "C"), '')) as h
    from (
      select coalesce(b.user_id, l.user_id)::text as user_id,
             (coalesce(b.credits, 0) - coalesce(l.total, 0))::text as diff
      from public.balances b
      full outer join (
        select user_id, sum(amount) as total from public.credit_ledger
        where source_type = 'balance' group by user_id
      ) l on l.user_id = b.user_id
      where coalesce(b.credits, 0) <> coalesce(l.total, 0)
    ) x`;
  if (!row || row.h == null) throw new Error('[db-mirror] ledger fingerprint returned no row');
  return row.h;
}
