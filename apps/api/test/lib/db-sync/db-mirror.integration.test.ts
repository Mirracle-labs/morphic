/**
 * Logical replication mirror and cold clone with three real databases. Wipes morphic_mirror_a_test,
 * morphic_mirror_local_test and morphic_mirror_b_test on the test host; skipped when they do not exist,
 * are not migrated, or wal_level is not logical.
 */
import test, { after, afterEach, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import {
  ALL_TABLE_NAMES,
  MIRROR_NAME,
  checkMirrorStatus,
  cloneDatabase,
  compareDatabases,
  createDbHandle,
  createSlot,
  createSubscription,
  detachSubscription,
  dropSlotIfExists,
  ensurePublication,
  extractExecuteRows,
  openPg,
  schema as s,
  waitForInitialSync,
  waitUntilMatch,
  warnCleanup,
  type DbHandle,
} from '@morphic/db';
import type { SyncLogger, SyncTracker } from '../../../src/lib/db-sync/db-sync-log';
import { resetMirrorHealthStateForTests, runMirrorHealthJob } from '../../../src/lib/db-sync/db-mirror-monitor';

// Not the databases of db-switch.integration.test.ts: test files run in parallel and each file wipes its own.
const urlFor = (name: string): string => {
  const u = new URL(process.env.DATABASE_URL!);
  u.pathname = `/${name}`;
  return u.toString();
};
const A = urlFor('morphic_mirror_a_test');
const LOCAL = urlFor('morphic_mirror_local_test');
const B = urlFor('morphic_mirror_b_test');

let dbA: DbHandle, dbLocal: DbHandle, dbB: DbHandle;

async function available(url: string): Promise<boolean> {
  const h = createDbHandle(url, { max: 1 });
  try {
    await h.db.execute(sql`select 1 from public.users limit 1`);
    return true;
  } catch {
    return false;
  } finally {
    await h.close();
  }
}

async function walIsLogical(url: string): Promise<boolean> {
  const h = createDbHandle(url, { max: 1 });
  try {
    const [row] = extractExecuteRows<{ w: string }>(await h.db.execute(sql`select current_setting('wal_level') as w`));
    return row?.w === 'logical';
  } finally {
    await h.close();
  }
}

const ready = (await Promise.all([A, LOCAL, B].map(available))).every(Boolean) && (await walIsLogical(A));
const opts = { skip: ready ? false : 'needs morphic_mirror_{a,local,b}_test and wal_level=logical' };

async function wipe(h: DbHandle): Promise<void> {
  const [row] = extractExecuteRows<{ db: string }>(await h.db.execute(sql`select current_database() as db`));
  assert.match(row!.db, /^morphic_mirror_(a|local|b)_test$/);
  const tables = extractExecuteRows<{ t: string }>(
    await h.db.execute(sql`select tablename as t from pg_tables where schemaname = 'public'`),
  );
  await h.db.execute(sql.raw(`TRUNCATE ${tables.map((x) => `"public"../../../src/lib/db-sync"${x.t}"`).join(', ')} CASCADE`));
}

interface Seeded {
  userId: string;
  keyId: string;
  oldKeyId: string;
  sessionId: string;
  paymentId: string;
}

async function seed(h: DbHandle): Promise<Seeded> {
  const d = h.db as any;
  const userId = randomUUID();
  const [keyId, oldKeyId, sessionId, paymentId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  await d.insert(s.users).values({ id: userId, name: 'Budi', email: `${userId}@test.local` });
  await d.insert(s.balances).values({ userId, credits: 10_000_000 });
  await d.insert(s.apiKeys).values([
    { id: keyId, userId, name: 'current', keyHash: randomUUID(), keyPrefix: 'mp-a' },
    { id: oldKeyId, userId, name: 'old', keyHash: randomUUID(), keyPrefix: 'mp-b' },
  ]);
  await d.insert(s.sessions).values({ id: sessionId, userId, token: randomUUID(), expiresAt: new Date(Date.now() + 3_600_000) });
  await d.insert(s.payments).values({
    id: paymentId,
    userId,
    provider: 'paypal',
    externalId: randomUUID(),
    amountCents: 2000,
    credits: 10_000_000,
    status: 'paid',
    paidAt: new Date(),
  });
  await d.insert(s.creditLedger).values({ userId, entryType: 'purchase', amount: 10_000_000, reference: `payment:${paymentId}` });
  await d.insert(s.usageRecords).values({ userId, apiKeyId: oldKeyId, requestId: randomUUID(), status: 'success' });
  return { userId, keyId, oldKeyId, sessionId, paymentId };
}

const insertUser = async (h: DbHandle, id: string = randomUUID()): Promise<string> => {
  await (h.db as any).insert(s.users).values({ id, name: 'Sari', email: `${id}@test.local` });
  return id;
};

const insertSessions = async (h: DbHandle, userId: string, count: number, userAgent?: string): Promise<void> => {
  const rows = Array.from({ length: count }, () => ({
    userId,
    token: randomUUID(),
    userAgent,
    expiresAt: new Date(Date.now() + 3_600_000),
  }));
  await (h.db as any).insert(s.sessions).values(rows);
};

async function countRows(h: DbHandle, table: string): Promise<number> {
  const [row] = extractExecuteRows<{ n: number }>(
    await h.db.execute(sql.raw(`select count(*)::int as n from "public"../../../src/lib/db-sync"${table}"`)),
  );
  assert.ok(row, `count of ${table} returned no row`);
  return row.n;
}

async function countAllTables(h: DbHandle): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of ALL_TABLE_NAMES) counts[table] = await countRows(h, table);
  return counts;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function poll<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await read();
  while (!done(value) && Date.now() < deadline) {
    await sleep(500);
    value = await read();
  }
  return value;
}

async function assertMirrored(source: string, destination: string): Promise<void> {
  const report = await waitUntilMatch(source, destination, { attempts: 20, delayMs: 500 });
  assert.equal(
    report.matches,
    true,
    `ledgerMatches=${report.ledgerMatches} ${JSON.stringify(report.tables.filter((t) => !t.matches))}`,
  );
}

/** The same steps as db:mirror-bootstrap, from A to LOCAL. */
async function bootstrapMirror(): Promise<void> {
  const a = openPg(A);
  const local = openPg(LOCAL);
  try {
    await ensurePublication(a);
    await createSlot(a);
    await createSubscription(local, A, true);
    await waitForInitialSync(local, 60_000);
  } finally {
    await Promise.all([
      a.end({ timeout: 5 }).catch(warnCleanup('test bootstrap close a')),
      local.end({ timeout: 5 }).catch(warnCleanup('test bootstrap close local')),
    ]);
  }
}

async function setupMirror(): Promise<Seeded> {
  const seeded = await seed(dbA);
  await bootstrapMirror();
  return seeded;
}

async function waitUntilSubscriberActive(): Promise<void> {
  const status = await poll(() => checkMirrorStatus(A), (st) => st.active, 10_000);
  assert.equal(status.active, true, JSON.stringify(status));
}

/** A slot outlives the test that made it and keeps reserving WAL, so each step runs even if an earlier one fails. */
async function dropReplication(): Promise<void> {
  const local = openPg(LOCAL);
  const a = openPg(A);
  const b = openPg(B);
  const attempt = async (what: string, run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (err) {
      console.warn(`[db-mirror test] cleanup failed (${what}):`, err);
    }
  };
  try {
    await attempt('detach subscription', () => detachSubscription(local));
    await attempt('drop slot on a', () => dropSlotIfExists(a));
    await attempt('drop slot on b', () => dropSlotIfExists(b));
  } finally {
    await Promise.all([
      local.end({ timeout: 5 }).catch(warnCleanup('test cleanup close local')),
      a.end({ timeout: 5 }).catch(warnCleanup('test cleanup close a')),
      b.end({ timeout: 5 }).catch(warnCleanup('test cleanup close b')),
    ]);
  }
}

before(() => {
  dbA = createDbHandle(A, { max: 2 });
  dbLocal = createDbHandle(LOCAL, { max: 2 });
  dbB = createDbHandle(B, { max: 2 });
});
after(async () => {
  await Promise.all([dbA, dbLocal, dbB].map((h) => h.close()));
});
beforeEach(async () => {
  if (!ready) return;
  // An interrupted run leaves its subscription behind. It must be gone before the wipe, or the TRUNCATE is replicated.
  await dropReplication();
  await Promise.all([wipe(dbA), wipe(dbLocal), wipe(dbB)]);
});
afterEach(async () => {
  if (!ready) return;
  await dropReplication();
});

test('clone copies 24 and empties 4', opts, async () => {
  await seed(dbLocal);
  const bUserId = await insertUser(dbB);
  await insertSessions(dbB, bUserId, 1);

  const clone = await cloneDatabase({ sourceUrl: LOCAL, destinationUrl: B });
  assert.equal(clone.committed, true);
  assert.equal(clone.tables.length, 24);
  assert.equal((await compareDatabases(LOCAL, B)).matches, true);
  for (const table of ['sessions', 'verifications', 'job_leases', 'request_logs']) {
    assert.equal(await countRows(dbB, table), 0, table);
  }
});

test('clone refuses the same database', opts, async () => {
  await assert.rejects(cloneDatabase({ sourceUrl: A, destinationUrl: A }), /same database/);
});

test('clone refuses an unknown table and leaves the destination untouched', opts, async () => {
  const x = await seed(dbB);
  await dbB.db.execute(sql`create table public.zz_extra(id int)`);
  try {
    await assert.rejects(cloneDatabase({ sourceUrl: LOCAL, destinationUrl: B }), { reason: 'unknown-table' });
    const users = await (dbB.db as any).select({ id: s.users.id }).from(s.users);
    assert.deepEqual(users, [{ id: x.userId }]);
  } finally {
    await dbB.db.execute(sql`drop table public.zz_extra`);
  }
});

test('clone dry run commits nothing', opts, async () => {
  await seed(dbLocal);
  // B differs from LOCAL on purpose: with two seeded databases a wrong commit would leave the counts equal.
  const bUserId = await insertUser(dbB);
  const countsBefore = await countAllTables(dbB);

  const clone = await cloneDatabase({ sourceUrl: LOCAL, destinationUrl: B, dryRun: true });
  assert.equal(clone.committed, false);
  assert.deepEqual(await countAllTables(dbB), countsBefore);
  const users = await (dbB.db as any).select({ id: s.users.id }).from(s.users);
  assert.deepEqual(users, [{ id: bUserId }]);
});

test('bootstrap copies the data by replication', opts, async () => {
  await setupMirror();
  await assertMirrored(A, LOCAL);
});

test('live changes replicate, including deletes and microseconds', opts, async () => {
  const x = await setupMirror();
  const d = dbA.db as any;
  await d.insert(s.apiKeys).values({ userId: x.userId, name: 'new', keyHash: randomUUID(), keyPrefix: 'mp-c' });
  await d.update(s.users).set({ name: 'Budi Santoso' }).where(eq(s.users.id, x.userId));
  await dbA.db.execute(
    sql`update public.users set updated_at = '2026-01-01 00:00:00.123456+00' where id = ${x.userId}`,
  );
  await d.delete(s.apiKeys).where(eq(s.apiKeys.id, x.oldKeyId));

  await assertMirrored(A, LOCAL);

  const local = openPg(LOCAL);
  try {
    await local`set timezone = 'UTC'`;
    const [row] = await local<{ u: string }[]>`select updated_at::text as u from public.users where id = ${x.userId}`;
    assert.ok(row?.u.endsWith('.123456+00'), `updated_at on local is ${row?.u}`);
  } finally {
    await local.end({ timeout: 5 }).catch(warnCleanup('test close local'));
  }
});

test('excluded tables are not replicated', opts, async () => {
  const x = await setupMirror();
  await insertSessions(dbA, x.userId, 1);
  await sleep(3000);
  assert.equal(await countRows(dbLocal, 'sessions'), 0);
});

test('re-pointing a RESTRICT foreign key replicates', opts, async () => {
  const d = dbA.db as any;
  const [p1, p2, modelId, poolId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  await d.insert(s.providers).values([
    { id: p1, name: `p1-${p1}`, baseUrl: 'https://p1.test.local' },
    { id: p2, name: `p2-${p2}`, baseUrl: 'https://p2.test.local' },
  ]);
  // The model belongs to P2: models.provider_id cascades, and the pool row restricts deleting its model.
  await d.insert(s.models).values({
    id: modelId,
    providerId: p2,
    publicModelId: `model-${modelId}`,
    providerModelId: 'upstream-model',
    displayName: 'Test model',
    contextLength: 8000,
    inputCreditsPer1m: 1,
    outputCreditsPer1m: 1,
  });
  await d.insert(s.modelProviderPool).values({ id: poolId, modelId, providerId: p1, providerModelId: 'upstream-model', priority: 1 });
  await setupMirror();

  await d.update(s.modelProviderPool).set({ providerId: p2 }).where(eq(s.modelProviderPool.id, poolId));
  await d.delete(s.providers).where(eq(s.providers.id, p1));

  await assertMirrored(A, LOCAL);
});

test('switch: after a clone the mirror follows the new source', opts, async () => {
  await setupMirror();
  await cloneDatabase({ sourceUrl: LOCAL, destinationUrl: B });

  const local = openPg(LOCAL);
  const a = openPg(A);
  const b = openPg(B);
  try {
    await detachSubscription(local);
    await dropSlotIfExists(a);
    await ensurePublication(b);
    await createSlot(b);
    await createSubscription(local, B, false);
  } finally {
    await Promise.all([
      local.end({ timeout: 5 }).catch(warnCleanup('test switch close local')),
      a.end({ timeout: 5 }).catch(warnCleanup('test switch close a')),
      b.end({ timeout: 5 }).catch(warnCleanup('test switch close b')),
    ]);
  }
  await insertUser(dbB);

  await assertMirrored(B, LOCAL);
});

test('status reports the slot and its subscriber', opts, async () => {
  await setupMirror();
  assert.equal((await checkMirrorStatus(A)).slotExists, true);
  await waitUntilSubscriberActive();
});

test('a slot in use cannot be dropped', opts, async () => {
  await setupMirror();
  await waitUntilSubscriberActive();

  const a = openPg(A);
  try {
    await assert.rejects(dropSlotIfExists(a, MIRROR_NAME, 1000), { reason: 'slot-in-use' });
  } finally {
    await a.end({ timeout: 5 }).catch(warnCleanup('test close a'));
  }
});

test('a healthy idle subscriber makes progress on WAL it does not apply', opts, async (t) => {
  const x = await setupMirror();
  const first = (await checkMirrorStatus(A)).confirmedLsn;
  assert.ok(first, 'slot has no confirmed position');
  const startedAt = Date.now();
  await insertSessions(dbA, x.userId, 500);

  const last = await poll(() => checkMirrorStatus(A), (st) => st.confirmedLsn !== first, 30_000);
  t.diagnostic(`confirmedLsn ${first} -> ${last.confirmedLsn} after ${Date.now() - startedAt} ms`);
  assert.ok(last.confirmedLsn, 'slot lost its confirmed position');
  assert.notEqual(last.confirmedLsn, first, 'confirmed position never moved: stall detection would raise false alarms');
});

test('a stalled subscriber is reported', opts, async (t) => {
  await setupMirror();
  // The same primary key on both sides makes the apply worker fail on every retry.
  const conflictId = await insertUser(dbLocal);
  await insertUser(dbA, conflictId);
  await insertSessions(dbA, conflictId, 2000, 'x'.repeat(1024));

  const calls: Array<{ method: 'ok' | 'fail' | 'block'; label: string; error?: string; lagBytes?: unknown }> = [];
  const fakeTracker: SyncTracker = {
    ok: (label, fields) => void calls.push({ method: 'ok', label, lagBytes: fields.lagBytes }),
    fail: (label, fields, err) => void calls.push({ method: 'fail', label, error: String(err), lagBytes: fields.lagBytes }),
    block: (label, _fields, err) => void calls.push({ method: 'block', label, error: String(err) }),
    status: () => ({ lastOkAt: null, lastFailAt: null, consecutiveFailures: 0, suppressedAlerts: 0 }),
  };
  const silentLog: SyncLogger = { info: () => {}, warn: () => {}, error: () => {} };
  const run = () =>
    runMirrorHealthJob('periodic', { check: () => checkMirrorStatus(A), tracker: fakeTracker, log: silentLog });

  const savedFallback = process.env.DATABASE_URL_FALLBACK;
  process.env.DATABASE_URL_FALLBACK = LOCAL;
  try {
    resetMirrorHealthStateForTests();
    await run();
    const firstCalls = calls.length;
    await sleep(15_000);
    await run();

    t.diagnostic(`health job calls: ${JSON.stringify(calls)}`);
    const secondRun = calls.slice(firstCalls);
    assert.ok(
      secondRun.some((c) => c.method === 'fail' && /stalled|disconnected/.test(c.error ?? '')),
      `second run recorded ${JSON.stringify(secondRun)}`,
    );
  } finally {
    if (savedFallback === undefined) delete process.env.DATABASE_URL_FALLBACK;
    else process.env.DATABASE_URL_FALLBACK = savedFallback;
  }
});
