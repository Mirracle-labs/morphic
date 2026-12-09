import { sql as dsql } from 'drizzle-orm';
import type { Sql } from 'postgres';
import { createDbHandle, extractExecuteRows, getConnectionString } from './index.ts';
import { MIRROR_NAME, MIRROR_TABLES, MirrorBlockedError, directNeonUrl, q, warnCleanup } from './mirror-shared.ts';

const NAME_RE = /^[a-z_][a-z0-9_]{0,62}$/;

function checkName(name: string): string {
  if (!NAME_RE.test(name)) throw new Error(`[db-mirror] invalid replication object name: ${name}`);
  return name;
}

/** Source side (the active or soon-to-be-active Neon). */
export async function assertLogicalWal(source: Sql, label: string): Promise<void> {
  const [r] = await source<{ w: string }[]>`select current_setting('wal_level') as w`;
  if (r?.w !== 'logical') {
    throw new MirrorBlockedError('wal-level-not-logical', `${label}: enable logical replication in the Neon console (Settings > Postgres)`);
  }
}

/** Source side. Creates the publication, or resets its table list to exactly the 22 mirrored tables. */
export async function ensurePublication(source: Sql, name = MIRROR_NAME): Promise<void> {
  checkName(name);
  const list = MIRROR_TABLES.map((t) => `public.${q(t.name)}`).join(', ');
  const [row] = await source<{ n: number }[]>`select count(*)::int as n from pg_publication where pubname = ${name}`;
  if (row!.n === 0) {
    await source.unsafe(`CREATE PUBLICATION ${q(name)} FOR TABLE ${list}`);
  } else {
    await source.unsafe(`ALTER PUBLICATION ${q(name)} SET TABLE ${list}`);
  }
}

/**
 * Source side. Refuses to drop a slot a subscriber is still using.
 * Right after detachSubscription the publisher's walsender may not have exited yet, so `active` is polled
 * for up to activeWaitMs before giving up.
 */
export async function dropSlotIfExists(
  source: Sql,
  slot = MIRROR_NAME,
  activeWaitMs = 10_000,
): Promise<'dropped' | 'absent'> {
  checkName(slot);
  const deadline = Date.now() + activeWaitMs;
  while (true) {
    const [s] = await source<{ active: boolean }[]>`select active from pg_replication_slots where slot_name = ${slot}`;
    if (!s) return 'absent';
    if (!s.active) break;
    if (Date.now() >= deadline) throw new MirrorBlockedError('slot-in-use', `slot ${slot} is still used by a subscriber`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  await source`select pg_drop_replication_slot(${slot})`;
  return 'dropped';
}

/**
 * Source side. An interrupted initial copy leaves table-sync slots (pg_<oid>_sync_<relid>_<sysid>) that keep reserving WAL.
 * Only inactive ones are dropped. Returns how many were dropped.
 */
export async function dropOrphanSyncSlots(source: Sql): Promise<number> {
  const rows = await source<{ slot_name: string }[]>`
    select slot_name from pg_replication_slots
    where slot_type = 'logical' and not active and slot_name ~ '^pg_[0-9]+_sync_[0-9]+_[0-9]+$'`;
  for (const r of rows) await source`select pg_drop_replication_slot(${r.slot_name})`;
  return rows.length;
}

/** Source side. Created before the subscription so the same code works on Neon and on one local test server. */
export async function createSlot(source: Sql, slot = MIRROR_NAME): Promise<void> {
  checkName(slot);
  await source`select pg_create_logical_replication_slot(${slot}, 'pgoutput')`;
}

/** Local side, superuser connection. Leaves the remote slot alone, so it works even when the old source is unreachable. */
export async function detachSubscription(localAdmin: Sql, name = MIRROR_NAME): Promise<'dropped' | 'absent'> {
  checkName(name);
  const [row] = await localAdmin<{ n: number }[]>`select count(*)::int as n from pg_subscription where subname = ${name}`;
  if (row!.n === 0) return 'absent';
  await localAdmin.unsafe(`ALTER SUBSCRIPTION ${q(name)} DISABLE`);
  await localAdmin.unsafe(`ALTER SUBSCRIPTION ${q(name)} SET (slot_name = NONE)`);
  await localAdmin.unsafe(`DROP SUBSCRIPTION ${q(name)}`);
  return 'dropped';
}

/** Local side, superuser connection. The slot must already exist on the source (createSlot). */
export async function createSubscription(
  localAdmin: Sql,
  sourceUrl: string,
  copyData: boolean,
  name = MIRROR_NAME,
): Promise<void> {
  checkName(name);
  const conn = directNeonUrl(sourceUrl).replace(/'/g, "''");
  await localAdmin.unsafe(
    `CREATE SUBSCRIPTION ${q(name)} CONNECTION '${conn}' PUBLICATION ${q(name)} ` +
      `WITH (create_slot = false, slot_name = '${name}', copy_data = ${copyData ? 'true' : 'false'}, enabled = true)`,
  );
}

/** Local side. Waits until every table of the subscription finished its initial copy. */
export async function waitForInitialSync(localAdmin: Sql, timeoutMs = 10 * 60_000, name = MIRROR_NAME): Promise<void> {
  checkName(name);
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const [r] = await localAdmin<{ pending: number; total: number }[]>`
      select count(*) filter (where r.srsubstate not in ('r', 's'))::int as pending, count(*)::int as total
      from pg_subscription_rel r
      join pg_subscription s on s.oid = r.srsubid
      where s.subname = ${name}`;
    if (r!.total === MIRROR_TABLES.length && r!.pending === 0) return;
    if (Date.now() > deadline) {
      throw new MirrorBlockedError('initial-sync-timeout', `pending=${r!.pending} total=${r!.total}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

export interface MirrorStatus {
  slotExists: boolean;
  active: boolean;
  /** Bytes of WAL the subscriber has not confirmed yet. null = the slot has no confirmed position (treated as unhealthy). */
  lagBytes: number | null;
  /** confirmed_flush_lsn as text, null when unknown. Used to detect a stalled subscriber between two checks. */
  confirmedLsn: string | null;
}

/** Read-only check on the source. Used by the API health job; works through the Neon HTTP driver. */
export async function checkMirrorStatus(sourceUrl: string = getConnectionString(), slot = MIRROR_NAME): Promise<MirrorStatus> {
  checkName(slot);
  const h = createDbHandle(sourceUrl, { max: 1 });
  try {
    const rows = extractExecuteRows<{ active: boolean; lag: string | null; confirmed: string | null }>(
      await h.db.execute(dsql`
        select active,
               confirmed_flush_lsn::text as confirmed,
               pg_wal_lsn_diff(pg_current_wal_lsn(), confirmed_flush_lsn)::bigint::text as lag
        from pg_replication_slots
        where slot_name = ${slot}`),
    );
    const r = rows[0];
    if (!r) return { slotExists: false, active: false, lagBytes: null, confirmedLsn: null };
    return {
      slotExists: true,
      active: r.active === true,
      lagBytes: r.lag === null ? null : Number(r.lag),
      confirmedLsn: r.confirmed,
    };
  } finally {
    await h.close().catch(warnCleanup('mirror status close'));
  }
}
