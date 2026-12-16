/**
 * Pooling Phase 1E: route-plan failover loop + adapter timeouts.
 *
 * Real DB via `app.request`; upstreams are real HTTP servers so TTFB/total
 * timeouts and abort paths behave like production. Circuit state is swapped for
 * a counting in-memory store so recordFailure call counts and keys are exact.
 */
import { after, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { db, schema as s, withTransaction } from '@morphic/db';
import { getBalance, grantCredits, grantEntitlement, grantPackage, reserve } from '@morphic/db/billing';
import { eq, inArray } from 'drizzle-orm';
import {
  contentChunk,
  endSse,
  okCompletionBody,
  openSse,
  serveMode,
  usageChunk,
  writeSse,
  startMockUpstream,
  type MockUpstream,
  type MockUpstreamMode,
} from '../test-helpers/mock-upstream';
import type { CircuitStore } from '../domain/circuit-breaker';
import type { ProviderAlertEvent } from '../domain/completion';
import {
  buildPoolStickyKey,
  createMemoryPoolStateStore,
  readPoolShareCounts,
  readStickyModel,
  setPoolStateStoreForTests,
  writeStickyModel,
} from '../domain/pool-state';

process.env.TEST_UPSTREAM_KEY = 'sk-test';
process.env.RESPONSES_API_ENABLED = 'true';
// One failure opens a circuit by default in this file; individual tests can set
// a half-open state directly instead.
process.env.CB_FAILURE_THRESHOLD = '1';
process.env.CB_FAILURE_WINDOW_MS = '60000';
process.env.CB_OPEN_DURATION_MS = '60000';

const { app } = await import('../app');
const { invalidateRouterCache, setRouterSnapshotLoaderForTests } = await import('../domain/router');
const { drainSettlements } = await import('../domain/completion');
const { checkCircuit, setCircuitStoreForTests } = await import('../domain/circuit-breaker');
const { startCompletion } = await import('../domain/completion');

const uid = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const failureKey = (providerId: string, providerModelId: string) => `cb:${providerId}:${providerModelId}`;

// ── Counting circuit store (test seam) ──────────────────────────────────────

interface SpyStore extends CircuitStore {
  incrCalls: string[];
  delCalls: string[];
}

function createSpyStore(): SpyStore {
  const hashes = new Map<string, { h: Record<string, string>; expiresAt: number }>();
  const trials = new Map<string, number>();
  const incrCalls: string[] = [];
  const delCalls: string[] = [];

  const read = (key: string): Record<string, string> => {
    const entry = hashes.get(key);
    if (!entry || entry.expiresAt <= Date.now()) {
      hashes.delete(key);
      return {};
    }
    return entry.h;
  };

  return {
    incrCalls,
    delCalls,
    async get(key) {
      return read(key);
    },
    async incrFailures(key) {
      incrCalls.push(key);
      const current = read(key);
      const failures = Number(current.failures ?? 0) + 1;
      hashes.set(key, {
        h: { ...current, failures: String(failures) },
        expiresAt: Date.now() + 60_000,
      });
      return failures;
    },
    async set(key, fields, ttlMs) {
      hashes.set(key, { h: { ...read(key), ...fields }, expiresAt: Date.now() + ttlMs });
    },
    async del(key) {
      delCalls.push(key);
      hashes.delete(key);
      trials.delete(key);
    },
    async setNx(key, ttlMs) {
      const now = Date.now();
      const current = trials.get(key);
      if (current !== undefined && current > now) return false;
      trials.set(key, now + ttlMs);
      return true;
    },
  };
}

// ── DB fixtures ─────────────────────────────────────────────────────────────

const created = {
  providerIds: [] as string[],
  modelIds: [] as string[],
  poolIds: [] as string[],
  modelPoolIds: [] as string[],
};

async function mkUser(credits = 1_000_000) {
  const tag = uid();
  const [user] = await db.insert(s.users).values({ name: 'p1e', email: `p1e-${tag}@p1e.test` }).returning();
  if (credits) {
    await grantCredits({ userId: user!.id, amount: credits, entryType: 'admin_adjustment', reference: 'test' });
  }
  const rawKey = `mp-${randomUUID().replaceAll('-', '')}`;
  const [apiKey] = await db
    .insert(s.apiKeys)
    .values({
      userId: user!.id,
      name: 'p1e',
      keyHash: createHash('sha256').update(rawKey).digest('hex'),
      keyPrefix: rawKey.slice(0, 10),
    })
    .returning();
  return { user: user!, rawKey, apiKeyId: apiKey!.id };
}

async function mkProvider(baseUrl: string, opts: { credentialReference?: string | null } = {}) {
  const tag = uid();
  const [provider] = await db
    .insert(s.providers)
    .values({
      name: `p1e-${tag}`,
      baseUrl,
      credentialReference: opts.credentialReference === undefined ? 'env:TEST_UPSTREAM_KEY' : opts.credentialReference,
    })
    .returning();
  created.providerIds.push(provider!.id);
  return provider!;
}

async function mkModel(
  providerId: string,
  opts: {
    providerModelId?: string;
    fallbackProviderId?: string | null;
    status?: 'active' | 'inactive' | 'deprecated';
    replacementModelAlias?: string | null;
    cost?: number | null;
    cachedPrice?: number | null;
    providerCostCached?: number | null;
    inputPrice?: number;
    outputPrice?: number;
    capabilities?: string[];
    poolId?: string | null;
    poolWeight?: number;
    imageTokenAllowance?: number | null;
    contextLength?: number;
  } = {},
) {
  const tag = uid();
  const [model] = await db
    .insert(s.models)
    .values({
      providerId,
      fallbackProviderId: opts.fallbackProviderId ?? null,
      publicModelId: `p1e-model-${tag}`,
      providerModelId: opts.providerModelId ?? `upstream/p1e-${tag}`,
      displayName: 'P1E',
      contextLength: opts.contextLength ?? 8192,
      inputCreditsPer1m: opts.inputPrice ?? 1_000_000,
      outputCreditsPer1m: opts.outputPrice ?? 1_000_000,
      cachedInputCreditsPer1m: opts.cachedPrice ?? null,
      providerCostInputPer1m: opts.cost ?? null,
      providerCostOutputPer1m: opts.cost ?? null,
      providerCostCachedInputPer1m: opts.providerCostCached ?? null,
      status: opts.status ?? 'active',
      replacementModelAlias: opts.replacementModelAlias ?? null,
      capabilities: opts.capabilities ?? [],
      poolId: opts.poolId ?? null,
      poolWeight: opts.poolWeight ?? 100,
      imageTokenAllowance: opts.imageTokenAllowance ?? null,
    })
    .returning();
  created.modelIds.push(model!.id);
  invalidateRouterCache();
  return model!;
}

async function mkModelPool(opts: {
  inputCreditsPer1m?: number;
  outputCreditsPer1m?: number;
  cachedInputCreditsPer1m?: number | null;
  marginFloorBps?: number;
  floorEnabled?: boolean;
  status?: 'active' | 'inactive';
  maxAttempts?: number;
  slug?: string;
} = {}) {
  const tag = uid();
  const [pool] = await db
    .insert(s.modelPools)
    .values({
      slug: opts.slug ?? `p2-pool-${tag}`.slice(0, 32),
      displayName: 'P2 pool',
      inputCreditsPer1m: opts.inputCreditsPer1m ?? 1_000_000,
      outputCreditsPer1m: opts.outputCreditsPer1m ?? 1_000_000,
      cachedInputCreditsPer1m: opts.cachedInputCreditsPer1m ?? null,
      marginFloorBps: opts.marginFloorBps ?? 1500,
      floorEnabled: opts.floorEnabled ?? true,
      status: opts.status ?? 'active',
      maxAttempts: opts.maxAttempts ?? 4,
    })
    .returning();
  created.modelPoolIds.push(pool!.id);
  invalidateRouterCache();
  return pool!;
}

async function mkPool(
  modelId: string,
  providerId: string,
  opts: {
    providerModelId: string;
    priority: number;
    costInputPer1m?: number | null;
    costOutputPer1m?: number | null;
    costCachedInputPer1m?: number | null;
    supportsVision?: boolean;
    supportsTools?: boolean;
  },
) {
  const [row] = await db
    .insert(s.modelProviderPool)
    .values({
      modelId,
      providerId,
      providerModelId: opts.providerModelId,
      priority: opts.priority,
      weight: 100,
      isEnabled: true,
      supportsTools: opts.supportsTools ?? true,
      supportsVision: opts.supportsVision ?? false,
      costInputPer1m: opts.costInputPer1m ?? null,
      costOutputPer1m: opts.costOutputPer1m ?? null,
      costCachedInputPer1m: opts.costCachedInputPer1m ?? null,
    })
    .returning();
  created.poolIds.push(row!.id);
  invalidateRouterCache();
  return row!;
}

afterEach(() => {
  setCircuitStoreForTests(null);
  setRouterSnapshotLoaderForTests(null);
  delete process.env.POOL_ENABLED;
  delete process.env.MAX_POOL_ATTEMPTS;
  delete process.env.UPSTREAM_TTFB_TIMEOUT_MS;
  delete process.env.UPSTREAM_TOTAL_TIMEOUT_MS;
  delete process.env.UPSTREAM_TIMEOUT_MS;
  invalidateRouterCache();
});

after(async () => {
  // A settlement still writing would deadlock with the deletes below, which null out the rows it holds.
  await drainSettlements();
  if (created.poolIds.length) {
    await db.delete(s.modelProviderPool).where(inArray(s.modelProviderPool.id, created.poolIds));
  }
  if (created.modelIds.length) {
    await db.delete(s.models).where(inArray(s.models.id, created.modelIds));
  }
  if (created.modelPoolIds.length) {
    await db.delete(s.modelPools).where(inArray(s.modelPools.id, created.modelPoolIds));
  }
  if (created.providerIds.length) {
    await db.delete(s.providers).where(inArray(s.providers.id, created.providerIds));
  }
});

// ── Upstream helpers ────────────────────────────────────────────────────────

/** One mock server; providers point at different path prefixes (`/p`, `/f`, `/p1`...). */
async function startRoutedUpstream(
  modes: Record<string, MockUpstreamMode>,
  hits: string[],
): Promise<MockUpstream> {
  return startMockUpstream(async (req, res) => {
    const prefix = new URL(req.url ?? '/', 'http://mock').pathname.split('/')[1] ?? 'p';
    hits.push(prefix);
    await serveMode(res, modes[prefix] ?? 'ok');
  });
}

const chat = (key: string, body: unknown, signal?: AbortSignal) =>
  app.request('/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });

const responses = (key: string, body: unknown) =>
  app.request('/v1/responses', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

async function usageRow(userId: string, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await db.select().from(s.usageRecords).where(eq(s.usageRecords.userId, userId));
    if (rows.length > 0) return rows[0]!;
    await delay(100);
  }
  throw new Error('usage row was not written');
}

async function requestLogsFor(userId: string, count: number, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await db.select().from(s.requestLogs).where(eq(s.requestLogs.userId, userId));
    if (rows.length >= count) return rows;
    await delay(100);
  }
  throw new Error(`expected ${count} request logs`);
}

async function reservationsFor(userId: string) {
  return db.select().from(s.reservations).where(eq(s.reservations.userId, userId));
}

async function requestLogFor(userId: string, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await db.select().from(s.requestLogs).where(eq(s.requestLogs.userId, userId));
    if (rows.length > 0) return rows[0]!;
    await delay(100);
  }
  throw new Error('request log was not written');
}

async function withUpstream<T>(upstream: MockUpstream, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } finally {
    await upstream.close();
  }
}

const userMsg = [{ role: 'user', content: 'hi' }];

test('402 distinguishes empty and held credit budgets on chat and Responses', async () => {
  const provider = await mkProvider('http://credit-refusal.upstream.test');
  const model = await mkModel(provider.id);
  const empty = await mkUser(0);
  const body = { model: model.publicModelId, messages: userMsg, max_tokens: 50 };
  const responsesBody = { model: model.publicModelId, input: 'hi', max_output_tokens: 50 };

  for (const [label, request] of [
    ['chat', () => chat(empty.rawKey, body)],
    ['responses', () => responses(empty.rawKey, responsesBody)],
  ] as const) {
    const res = await request();
    assert.equal(res.status, 402, `${label} status`);
    assert.equal(res.headers.get('retry-after'), null);
    const json = (await res.json()) as { error: { type: string; code: string; message: string } };
    assert.equal(json.error.type, 'insufficient_credits');
    assert.equal(json.error.code, 'insufficient_credits');
    assert.equal(json.error.message, 'Not enough credits: this request needs 51 credits and 0 are available.');
  }

  const held = await mkUser(150);
  await reserve({
    userId: held.user.id,
    apiKeyId: held.apiKeyId,
    model: {
      id: model.id,
      contextLength: model.contextLength,
      pricing: { inputCreditsPer1m: model.inputCreditsPer1m, outputCreditsPer1m: model.outputCreditsPer1m },
    },
    promptTokens: 0,
    requestedMaxTokens: 125,
    requestId: `held-${uid()}`,
  });

  for (const [label, request] of [
    ['chat', () => chat(held.rawKey, body)],
    ['responses', () => responses(held.rawKey, responsesBody)],
  ] as const) {
    const res = await request();
    assert.equal(res.status, 402, `${label} status`);
    assert.equal(res.headers.get('retry-after'), '5');
    const json = (await res.json()) as { error: { type: string; code: string; message: string } };
    assert.equal(json.error.type, 'insufficient_credits');
    assert.equal(json.error.code, 'in_flight_budget_exhausted');
    assert.equal(
      json.error.message,
      'Your other requests are holding credits: this one needs 51 and 25 are free. Retry when they finish. You can also lower the output token limit.',
    );
  }

  const emptyLogs = await requestLogsFor(empty.user.id, 2);
  assert.deepEqual(emptyLogs.map((log) => log.errorType), ['insufficient_credits', 'insufficient_credits']);
  const heldLogs = await requestLogsFor(held.user.id, 2);
  assert.deepEqual(heldLogs.map((log) => log.errorType), ['in_flight_budget_exhausted', 'in_flight_budget_exhausted']);
});

test('402 held only by an unlimited pass hides credit amounts', async () => {
  const provider = await mkProvider('http://unlimited-refusal.upstream.test');
  const model = await mkModel(provider.id);
  const { user, rawKey, apiKeyId } = await mkUser(0);
  const [passPackage] = await db
    .insert(s.packages)
    .values({
      name: `unlimited-refusal-${uid()}`,
      kind: 'unlimited',
      creditAllowance: 100,
      modelId: model.id,
    })
    .returning();
  await withTransaction((tx) =>
    grantPackage(tx, {
      userId: user.id,
      pkg: passPackage!,
      amount: 100,
      source: 'purchase',
      reference: `unlimited-refusal-${uid()}`,
    }),
  );
  await reserve({
    userId: user.id,
    apiKeyId,
    model: {
      id: model.id,
      contextLength: model.contextLength,
      pricing: { inputCreditsPer1m: model.inputCreditsPer1m, outputCreditsPer1m: model.outputCreditsPer1m },
    },
    promptTokens: 0,
    requestedMaxTokens: 70,
    requestId: `unlimited-held-${uid()}`,
  });

  const res = await chat(rawKey, { model: model.publicModelId, messages: userMsg, max_tokens: 50 });
  assert.equal(res.status, 402);
  assert.equal(res.headers.get('retry-after'), '5');
  const json = (await res.json()) as { error: { code: string; message: string } };
  assert.equal(json.error.code, 'in_flight_budget_exhausted');
  assert.equal(
    json.error.message,
    "Your other requests are using this pass's remaining allowance. Retry when they finish.",
  );
});

// ── Appendix B: one integration test per row ────────────────────────────────

interface Row {
  name: string;
  mode: MockUpstreamMode;
  failover: boolean;
  countAsFailure: boolean;
  /** Final envelope when this is the only candidate. */
  status: number;
  code: string;
}

const rows: Row[] = [
  { name: 'HTTP 400', mode: '400', failover: false, countAsFailure: false, status: 503, code: 'provider_error' },
  { name: 'HTTP 401', mode: '401', failover: true, countAsFailure: true, status: 503, code: 'provider_auth_failed' },
  { name: 'HTTP 402', mode: '402', failover: true, countAsFailure: true, status: 503, code: 'provider_auth_failed' },
  { name: 'HTTP 404', mode: '404', failover: true, countAsFailure: true, status: 503, code: 'provider_error' },
  { name: 'HTTP 429', mode: '429', failover: true, countAsFailure: true, status: 429, code: 'provider_rate_limited' },
  { name: 'HTTP 500', mode: '500', failover: true, countAsFailure: true, status: 503, code: 'provider_error' },
  { name: '200 non-JSON', mode: '200-non-JSON', failover: true, countAsFailure: true, status: 503, code: 'provider_error' },
  { name: '200 error body', mode: '200-error-body', failover: true, countAsFailure: true, status: 503, code: 'provider_error' },
];

for (const row of rows) {
  test(`1E Appendix B: ${row.name} fails over=${row.failover}`, async () => {
    const hits: string[] = [];
    const upstream = await startRoutedUpstream({ p: row.mode, f: 'ok' }, hits);
    const store = createSpyStore();
    setCircuitStoreForTests(store);

    const primary = await mkProvider(`${upstream.baseUrl}/p`);
    const fallback = await mkProvider(`${upstream.baseUrl}/f`);
    const model = await mkModel(primary.id, { fallbackProviderId: fallback.id });
    const { user, rawKey } = await mkUser();

    try {
      await withUpstream(upstream, async () => {
        const res = await chat(rawKey, { model: model.publicModelId, messages: userMsg });
        assert.equal(res.status, row.failover ? 200 : row.status);
        if (!row.failover) {
          const body = await res.json();
          assert.equal(body.error.code, row.code);
          assert.equal(JSON.stringify(body).includes('mock upstream'), false);
          assert.ok(body.error.request_id);
        } else {
          const body = await res.json();
          assert.equal(body.choices.length, 1);
        }
      });

      assert.deepEqual(
        hits,
        row.failover ? ['p', 'f'] : ['p'],
        'only failover rows may reach the fallback provider',
      );
      // Primary counted exactly once when Appendix B says so; the fallback either
      // succeeded or was never called.
      assert.deepEqual(
        store.incrCalls,
        row.countAsFailure ? [failureKey(primary.id, model.providerModelId)] : [],
      );
      assert.equal((await usageRow(user.id)).status, row.failover ? 'success' : 'error');
    } finally {
      await upstream.close().catch(() => {});
    }
  });

  test(`1E Appendix B: ${row.name} terminal envelope is ${row.status} ${row.code}`, async () => {
    const hits: string[] = [];
    const upstream = await startRoutedUpstream({ p: row.mode }, hits);
    const store = createSpyStore();
    setCircuitStoreForTests(store);

    const provider = await mkProvider(`${upstream.baseUrl}/p`);
    const model = await mkModel(provider.id);
    const { user, rawKey } = await mkUser();

    await withUpstream(upstream, async () => {
      const res = await chat(rawKey, { model: model.publicModelId, messages: userMsg });
      assert.equal(res.status, row.status);
      const body = await res.json();
      assert.equal(body.error.code, row.code);
      assert.equal(JSON.stringify(body).includes('mock upstream'), false, 'no upstream text');
      assert.equal('status' in body.error, false, 'no upstream status');
      assert.ok(body.error.request_id);
    });

    assert.deepEqual(hits, ['p']);
    assert.deepEqual(
      store.incrCalls,
      row.countAsFailure ? [failureKey(provider.id, model.providerModelId)] : [],
    );
    assert.equal((await usageRow(user.id)).status, 'error');
    assert.equal((await reservationsFor(user.id))[0]?.status, 'settled');
  });
}

// ── Transport failures and timeouts ─────────────────────────────────────────

test('1E: TTFB hang fails over within the configured budget and counts as ttfb_timeout', async () => {
  process.env.UPSTREAM_TTFB_TIMEOUT_MS = '200';
  const hits: string[] = [];
  const hitTimes: number[] = [];
  const upstream = await startMockUpstream(async (req, res) => {
    const prefix = new URL(req.url ?? '/', 'http://mock').pathname.split('/')[1] ?? 'p';
    hits.push(prefix);
    hitTimes.push(Date.now());
    await serveMode(res, prefix === 'p' ? 'hang-before-headers' : 'sse-ok');
  });
  const store = createSpyStore();
  setCircuitStoreForTests(store);

  const primary = await mkProvider(`${upstream.baseUrl}/p`);
  const fallback = await mkProvider(`${upstream.baseUrl}/f`);
  const model = await mkModel(primary.id, { fallbackProviderId: fallback.id });
  const { rawKey } = await mkUser();

  try {
    await withUpstream(upstream, async () => {
      const res = await chat(rawKey, { model: model.publicModelId, stream: true, messages: userMsg });
      assert.equal(res.status, 200);
      const text = await res.text();
      assert.match(text, /"content":"ok"/, 'the fallback stream was forwarded');
    });
  } finally {
    await upstream.close().catch(() => {});
  }

  assert.deepEqual(hits, ['p', 'f']);
  // Measured between the two dispatches, excluding DB setup before the first attempt.
  assert.ok(
    hitTimes[1]! - hitTimes[0]! < 5_000,
    `TTFB must abort the attempt quickly (took ${hitTimes[1]! - hitTimes[0]!}ms)`,
  );
  assert.deepEqual(store.incrCalls, [failureKey(primary.id, model.providerModelId)]);
});

test('1E: a single-provider TTFB timeout is 503 and counts toward the circuit', async () => {
  process.env.UPSTREAM_TTFB_TIMEOUT_MS = '60';
  const hits: string[] = [];
  const upstream = await startRoutedUpstream({ p: 'hang-before-headers' }, hits);
  const store = createSpyStore();
  setCircuitStoreForTests(store);

  const provider = await mkProvider(`${upstream.baseUrl}/p`);
  const model = await mkModel(provider.id);
  const { user, rawKey } = await mkUser();

  try {
    await withUpstream(upstream, async () => {
      const res = await chat(rawKey, { model: model.publicModelId, stream: true, messages: userMsg });
      assert.equal(res.status, 503);
      assert.equal((await res.json()).error.code, 'provider_timeout');
    });
  } finally {
    await upstream.close().catch(() => {});
  }

  assert.deepEqual(hits, ['p']);
  assert.deepEqual(store.incrCalls, [failureKey(provider.id, model.providerModelId)]);
  assert.equal((await usageRow(user.id)).status, 'error');
});

test('1E: a total timeout before any response fails over and counts toward the circuit', async () => {
  process.env.UPSTREAM_TOTAL_TIMEOUT_MS = '120';
  const hits: string[] = [];
  const upstream = await startRoutedUpstream({ p: 'hang-before-headers', f: 'ok' }, hits);
  const store = createSpyStore();
  setCircuitStoreForTests(store);

  const primary = await mkProvider(`${upstream.baseUrl}/p`);
  const fallback = await mkProvider(`${upstream.baseUrl}/f`);
  const model = await mkModel(primary.id, { fallbackProviderId: fallback.id });
  const { user, rawKey } = await mkUser();

  try {
    await withUpstream(upstream, async () => {
      const res = await chat(rawKey, { model: model.publicModelId, messages: userMsg });
      assert.equal(res.status, 200, 'nothing reached the client, so the fallback serves it');
    });
  } finally {
    await upstream.close().catch(() => {});
  }

  assert.deepEqual(hits, ['p', 'f']);
  assert.deepEqual(store.incrCalls, [failureKey(primary.id, model.providerModelId)]);
  assert.equal((await usageRow(user.id)).status, 'success');
});

test('multi-key: a rate-limited key fails over to the next key at once, cools down, and spares the circuit', async () => {
  process.env.PROVIDER_ENC_KEY ??= 'c'.repeat(64);
  const { encryptProviderKeys } = await import('@morphic/shared/provider-crypto');
  const { resetKeyCooldownsForTests } = await import('../domain/router');
  resetKeyCooldownsForTests();
  const seen: string[] = [];
  const upstream = await startMockUpstream(async (req, res) => {
    const key = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
    seen.push(key);
    await serveMode(res, key === 'sk-limited' ? '429' : 'ok');
  });
  const store = createSpyStore();
  setCircuitStoreForTests(store);

  const provider = await mkProvider(upstream.baseUrl, { credentialReference: null });
  await db
    .update(s.providers)
    .set({ encryptedCredentials: encryptProviderKeys(['sk-limited', 'sk-good']) })
    .where(eq(s.providers.id, provider.id));
  const model = await mkModel(provider.id);
  const { rawKey } = await mkUser();

  // Math.random 0 keeps build order, so the limited key is always tried first.
  const random = Math.random;
  Math.random = () => 0;
  try {
    await withUpstream(upstream, async () => {
      const first = await chat(rawKey, { model: model.publicModelId, messages: userMsg });
      assert.equal(first.status, 200);
      const second = await chat(rawKey, { model: model.publicModelId, messages: userMsg });
      assert.equal(second.status, 200);
    });
  } finally {
    Math.random = random;
    resetKeyCooldownsForTests();
  }

  assert.deepEqual(seen, ['sk-limited', 'sk-good', 'sk-good'], 'second request skips the cooling key');
  assert.deepEqual(store.incrCalls, [], 'a key-level 429 does not count against the provider');
});

test('multi-key: when every key is rate limited, the provider circuit counts it and the next provider serves', async () => {
  process.env.POOL_ENABLED = 'true';
  process.env.PROVIDER_ENC_KEY ??= 'c'.repeat(64);
  const { encryptProviderKeys } = await import('@morphic/shared/provider-crypto');
  const { resetKeyCooldownsForTests } = await import('../domain/router');
  resetKeyCooldownsForTests();
  const hits: string[] = [];
  const upstream = await startRoutedUpstream({ busy: '429', spare: 'ok' }, hits);
  const store = createSpyStore();
  setCircuitStoreForTests(store);

  const busy = await mkProvider(`${upstream.baseUrl}/busy`, { credentialReference: null });
  await db
    .update(s.providers)
    .set({ encryptedCredentials: encryptProviderKeys(['sk-b1', 'sk-b2']) })
    .where(eq(s.providers.id, busy.id));
  const spare = await mkProvider(`${upstream.baseUrl}/spare`);
  const model = await mkModel(busy.id);
  await mkPool(model.id, busy.id, { providerModelId: 'm-busy', priority: 0 });
  await mkPool(model.id, spare.id, { providerModelId: 'm-spare', priority: 1 });
  const { rawKey } = await mkUser();

  try {
    await withUpstream(upstream, async () => {
      const res = await chat(rawKey, { model: model.publicModelId, messages: userMsg });
      assert.equal(res.status, 200);
    });
  } finally {
    resetKeyCooldownsForTests();
  }

  assert.deepEqual(hits, ['busy', 'busy', 'spare']);
  assert.deepEqual(store.incrCalls, [failureKey(busy.id, 'm-busy')], 'only the last key, with none left free, counts');
});

test('speculative dispatch: a recent payer is dispatched alongside the reservation, an emptied one is still refused', async () => {
  let hits = 0;
  const upstream = await startMockUpstream(async (_req, res) => {
    hits += 1;
    await serveMode(res, 'ok', { content: 'secret answer' });
  });
  const model = await mkModel((await mkProvider(upstream.baseUrl)).id);
  const { user, rawKey } = await mkUser();

  await withUpstream(upstream, async () => {
    const first = await chat(rawKey, { model: model.publicModelId, messages: userMsg });
    assert.equal(first.status, 200);
    const second = await chat(rawKey, { model: model.publicModelId, messages: userMsg });
    assert.equal(second.status, 200);
    assert.equal(hits, 2, 'one upstream call per request, speculative or not');

    // Drain the wallet: the next request may reach the upstream early, but the client gets the refusal only.
    await drainSettlements();
    await grantCredits({ userId: user.id, amount: -(await getBalance(user.id)), entryType: 'admin_adjustment', reference: 'drain' });
    const third = await chat(rawKey, { model: model.publicModelId, messages: userMsg });
    assert.equal(third.status, 402);
    assert.doesNotMatch(await third.text(), /secret answer/);
    const fourth = await chat(rawKey, { model: model.publicModelId, messages: userMsg });
    assert.equal(fourth.status, 402);
    assert.ok(hits <= 3, 'after a refusal the user is back on the slow path: no early dispatch');
  });
});

test('speculative stream: a stream refused mid-way is cut and charges nothing', async () => {
  const upstream = await startMockUpstream(async (_req, res) => {
    await serveMode(res, 'sse-ok');
  });
  const model = await mkModel((await mkProvider(upstream.baseUrl)).id);
  const { user, rawKey } = await mkUser();

  await withUpstream(upstream, async () => {
    const warm = await chat(rawKey, { model: model.publicModelId, messages: userMsg, stream: true });
    assert.equal(warm.status, 200);
    await warm.text();
    await usageRow(user.id);
    await grantCredits({ userId: user.id, amount: -(await getBalance(user.id)), entryType: 'admin_adjustment', reference: 'drain' });

    const res = await chat(rawKey, { model: model.publicModelId, messages: userMsg, stream: true });
    await res.text();
    assert.ok(res.status === 402 || res.status === 200, `refused or cut, got ${res.status}`);
    await delay(500);
    assert.equal(await getBalance(user.id), 0, 'the refused request is never charged');
  });
});

test('speculative chat stream: a held-budget refusal replaces the generic abort error', async () => {
  const previousSpeculative = process.env.SPECULATIVE_DISPATCH;
  process.env.SPECULATIVE_DISPATCH = 'true';
  let upstreamCalls = 0;
  let markStreamStarted!: () => void;
  const streamStarted = new Promise<void>((resolve) => {
    markStreamStarted = resolve;
  });
  const upstream = await startMockUpstream(async (_req, res) => {
    upstreamCalls += 1;
    if (upstreamCalls === 1) {
      await serveMode(res, 'ok');
      return;
    }
    openSse(res);
    writeSse(res, contentChunk('partial output'));
    markStreamStarted();
    await new Promise<void>((resolve) => res.once('close', resolve));
  });
  const model = await mkModel((await mkProvider(upstream.baseUrl)).id);
  const { user, rawKey, apiKeyId } = await mkUser(300);
  const pricing = { inputCreditsPer1m: model.inputCreditsPer1m, outputCreditsPer1m: model.outputCreditsPer1m };

  let releaseBalance: () => void = () => {};
  let markBalanceLocked!: () => void;
  const balanceLocked = new Promise<void>((resolve) => {
    markBalanceLocked = resolve;
  });
  const balanceReleased = new Promise<void>((resolve) => {
    releaseBalance = resolve;
  });
  let lockTransaction: Promise<unknown> | null = null;

  try {
    const warm = await chat(rawKey, { model: model.publicModelId, messages: userMsg, max_tokens: 5 });
    assert.equal(warm.status, 200);
    await warm.text();
    await drainSettlements();
    await reserve({
      userId: user.id,
      apiKeyId,
      model: { id: model.id, contextLength: model.contextLength, pricing },
      promptTokens: 0,
      requestedMaxTokens: 250,
      requestId: `held-stream-${uid()}`,
    });

    lockTransaction = db.transaction(async (tx) => {
      await tx.select({ userId: s.balances.userId }).from(s.balances).where(eq(s.balances.userId, user.id)).for('update');
      markBalanceLocked();
      await balanceReleased;
    });
    await balanceLocked;
    const pendingResponse = chat(rawKey, {
      model: model.publicModelId,
      messages: userMsg,
      max_tokens: 100,
      stream: true,
    });
    await streamStarted;
    const response = await pendingResponse;
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    const first = await reader.read();
    assert.equal(first.done, false);
    const chunks = [decoder.decode(first.value)];
    releaseBalance();
    await lockTransaction;
    while (true) {
      const read = await reader.read();
      if (read.done) break;
      chunks.push(decoder.decode(read.value));
    }
    const text = chunks.join('');
    assert.match(text, /partial output/);
    assert.match(text, /"code":"in_flight_budget_exhausted"/);
    assert.match(text, /Your other requests are holding credits: this one needs 101 and 45 are free/);
    assert.match(text, /"type":"insufficient_credits"/);
    assert.match(text, /data: \[DONE\]/);
    assert.doesNotMatch(text, /provider_error|upstream provider error/);
  } finally {
    if (lockTransaction) {
      releaseBalance();
      await lockTransaction;
    }
    await upstream.close().catch(() => {});
    if (previousSpeculative === undefined) delete process.env.SPECULATIVE_DISPATCH;
    else process.env.SPECULATIVE_DISPATCH = previousSpeculative;
  }
});

test('stream: a live stream may outlast the total timeout; only an idle one is cut', async () => {
  process.env.UPSTREAM_TOTAL_TIMEOUT_MS = '150';
  process.env.UPSTREAM_STREAM_IDLE_TIMEOUT_MS = '200';
  const upstream = await startMockUpstream(async (req, res) => {
    openSse(res);
    if (new URL(req.url ?? '/', 'http://mock').pathname.startsWith('/idle')) {
      writeSse(res, contentChunk('first'));
      return; // then silence until the server closes
    }
    for (let i = 0; i < 4; i++) {
      writeSse(res, contentChunk(`part${i}`));
      await delay(80); // 320 ms in all: past the total budget, never idle for 200 ms
    }
    writeSse(res, usageChunk(3, 4));
    endSse(res);
  });
  const live = await mkModel((await mkProvider(upstream.baseUrl)).id);
  const idle = await mkModel((await mkProvider(`${upstream.baseUrl}/idle`)).id);
  const { rawKey } = await mkUser();

  try {
    await withUpstream(upstream, async () => {
      const ok = await chat(rawKey, { model: live.publicModelId, messages: userMsg, stream: true });
      const okText = await ok.text();
      assert.match(okText, /part3/);
      assert.match(okText, /\[DONE\]/);

      const started = Date.now();
      const cut = await chat(rawKey, { model: idle.publicModelId, messages: userMsg, stream: true });
      const cutText = await cut.text();
      assert.match(cutText, /first/);
      assert.ok(Date.now() - started < 5_000, 'the silent stream is cut by the idle timeout');
    });
  } finally {
    delete process.env.UPSTREAM_STREAM_IDLE_TIMEOUT_MS;
    await upstream.close().catch(() => {});
  }
});

test('stream idle timeout returns a provider timeout for chat and Responses and logs safe metadata once', async () => {
  const previousIdleTimeout = process.env.UPSTREAM_STREAM_IDLE_TIMEOUT_MS;
  process.env.UPSTREAM_STREAM_IDLE_TIMEOUT_MS = '200';
  const prompt = 'private prompt sentinel';
  const upstreamText = 'private upstream sentinel';
  const upstream = await startMockUpstream(async (_req, res) => {
    openSse(res);
    writeSse(res, contentChunk(upstreamText));
    await new Promise<void>((resolve) => res.once('close', resolve));
  });
  const provider = await mkProvider(upstream.baseUrl);
  const model = await mkModel(provider.id);
  const { user, rawKey } = await mkUser();
  const warnings: unknown[][] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args);
  const requestIds: string[] = [];

  try {
    await withUpstream(upstream, async () => {
      for (const [label, request] of [
        [
          'chat',
          () =>
            chat(rawKey, {
              model: model.publicModelId,
              messages: [{ role: 'user', content: prompt }],
              stream: true,
            }),
        ],
        [
          'responses',
          () => responses(rawKey, { model: model.publicModelId, input: prompt, stream: true }),
        ],
      ] as const) {
        const response = await request();
        assert.equal(response.status, 200, `${label} status`);
        requestIds.push(response.headers.get('x-request-id') ?? '');
        const text = await response.text();
        assert.match(text, /The model sent no data for 0\.2 seconds, so the response was cut\. Retry, or ask for a smaller output\./);
        assert.match(text, /provider_timeout/);
        if (label === 'chat') {
          assert.match(text, /"type":"server_error"/);
        } else {
          assert.match(text, /event: response\.failed/);
          assert.doesNotMatch(text, /event: response\.completed/);
        }
      }

      await drainSettlements();
      const requestLogs = await requestLogsFor(user.id, 2);
      assert.ok(requestLogs.every((log) => log.status === 'partial'));
      assert.ok(requestLogs.every((log) => log.errorType === 'stream_idle_timeout'));
    });
  } finally {
    console.warn = originalWarn;
    if (previousIdleTimeout === undefined) delete process.env.UPSTREAM_STREAM_IDLE_TIMEOUT_MS;
    else process.env.UPSTREAM_STREAM_IDLE_TIMEOUT_MS = previousIdleTimeout;
  }

  const streamWarnings = warnings.filter((args) => args[0] === '[gateway] upstream stream broke');
  assert.equal(streamWarnings.length, 2, 'chat and Responses each log one broken stream');
  for (const [index, [label, data]] of streamWarnings.entries()) {
    assert.equal(label, '[gateway] upstream stream broke');
    assert.deepEqual(data, {
      requestId: requestIds[index],
      model: model.publicModelId,
      provider: provider.name,
      reason: 'idle_timeout',
      idleMs: 200,
      outputTokens: Math.ceil(upstreamText.length / 4),
    });
    const serialized = JSON.stringify(data);
    for (const sensitive of [rawKey, prompt, upstreamText, 'sk-test']) {
      assert.equal(serialized.includes(sensitive), false, `${sensitive} must not appear in the warning`);
    }
  }
});

test('1E: non-streaming requests ignore the TTFB budget and only use the total timeout', async () => {
  process.env.UPSTREAM_TTFB_TIMEOUT_MS = '10';
  process.env.UPSTREAM_TOTAL_TIMEOUT_MS = '5000';
  const upstream = await startMockUpstream(async (_req, res) => {
    await delay(120);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(okCompletionBody('slow but valid')));
  });
  const provider = await mkProvider(upstream.baseUrl);
  const model = await mkModel(provider.id);
  const { rawKey } = await mkUser();

  await withUpstream(upstream, async () => {
    const res = await chat(rawKey, { model: model.publicModelId, messages: userMsg });
    assert.equal(res.status, 200);
    assert.match(await res.text(), /slow but valid/);
  });
});

// ── Loop contract ───────────────────────────────────────────────────────────

test('1E: three failing candidates mean exactly three dispatches and three failures', async () => {
  process.env.POOL_ENABLED = 'true';
  const hits: string[] = [];
  const upstream = await startRoutedUpstream({ p1: '500', p2: '500', p3: '500' }, hits);
  const store = createSpyStore();
  setCircuitStoreForTests(store);

  const p1 = await mkProvider(`${upstream.baseUrl}/p1`);
  const p2 = await mkProvider(`${upstream.baseUrl}/p2`);
  const p3 = await mkProvider(`${upstream.baseUrl}/p3`);
  const model = await mkModel(p1.id);
  await mkPool(model.id, p1.id, { providerModelId: `pool/${uid()}`, priority: 1 });
  await mkPool(model.id, p2.id, { providerModelId: `pool/${uid()}`, priority: 2 });
  await mkPool(model.id, p3.id, { providerModelId: `pool/${uid()}`, priority: 3 });
  const { user, rawKey } = await mkUser();
  const before = await getBalance(user.id);

  try {
    await withUpstream(upstream, async () => {
      const res = await chat(rawKey, { model: model.publicModelId, messages: userMsg });
      assert.equal(res.status, 503);
      assert.equal((await res.json()).error.code, 'provider_error');
    });
  } finally {
    await upstream.close().catch(() => {});
  }

  assert.deepEqual(hits, ['p1', 'p2', 'p3']);
  assert.equal(store.incrCalls.length, 3);
  // Keys must be (providerId, that pool entry's providerModelId).
  const poolRows = await db.select().from(s.modelProviderPool).where(eq(s.modelProviderPool.modelId, model.id));
  const expected = poolRows
    .map((row) => failureKey(row.providerId, row.providerModelId))
    .sort();
  assert.deepEqual([...store.incrCalls].sort(), expected);

  const rows = await reservationsFor(user.id);
  assert.equal(rows.length, 1, 'reservation is created once');
  assert.equal(rows[0]?.status, 'settled');
  assert.equal(await getBalance(user.id), before, 'full refund');
});

test('1E: a client abort records no failure and releases the half-open trial', async () => {
  const hits: string[] = [];
  const ac = new AbortController();
  // Abort only after the upstream was actually reached, so the dispatch is real.
  const upstream = await startMockUpstream(async (_req, res) => {
    hits.push('p');
    setTimeout(() => ac.abort(), 30);
    await serveMode(res, 'hang-before-headers');
  });
  const store = createSpyStore();
  setCircuitStoreForTests(store);

  const provider = await mkProvider(`${upstream.baseUrl}/p`);
  const model = await mkModel(provider.id, { providerModelId: `upstream/abort-${uid()}` });
  // Put the circuit in half-open so the route holds the single trial.
  await store.set(failureKey(provider.id, model.providerModelId), { state: 'half-open' }, 60_000);
  const { user, rawKey } = await mkUser();
  const before = await getBalance(user.id);

  try {
    await withUpstream(upstream, async () => {
      const res = await chat(
        rawKey,
        { model: model.publicModelId, stream: true, messages: userMsg },
        ac.signal,
      );
      // The client is gone; the gateway still settles instead of leaving the reservation open.
      assert.equal(res.status, 503);
    });
  } finally {
    await upstream.close().catch(() => {});
  }

  assert.deepEqual(hits, ['p']);
  assert.deepEqual(store.incrCalls, []);
  // A held trial would block this call; a released one admits the next probe.
  assert.equal((await checkCircuit(provider.id, model.providerModelId)).isTrial, true);
  assert.equal(await getBalance(user.id), before);
  assert.equal((await usageRow(user.id)).status, 'error');
});

test('1E: settlement uses the served fallback route upstream pricing', async () => {
  process.env.POOL_ENABLED = 'true';
  const hits: string[] = [];
  const upstream = await startRoutedUpstream({ p1: '500', p2: 'ok' }, hits);

  const p1 = await mkProvider(`${upstream.baseUrl}/p1`);
  const p2 = await mkProvider(`${upstream.baseUrl}/p2`);
  const model = await mkModel(p1.id);
  await mkPool(model.id, p1.id, {
    providerModelId: `pool/primary-${uid()}`,
    priority: 1,
    costInputPer1m: 1_000_000,
    costOutputPer1m: 1_000_000,
  });
  await mkPool(model.id, p2.id, {
    providerModelId: `pool/fallback-${uid()}`,
    priority: 2,
    costInputPer1m: 2_000_000,
    costOutputPer1m: 2_000_000,
  });
  const { user, rawKey } = await mkUser();

  try {
    await withUpstream(upstream, async () => {
      const res = await chat(rawKey, { model: model.publicModelId, messages: userMsg });
      assert.equal(res.status, 200);
    });
  } finally {
    await upstream.close().catch(() => {});
  }

  assert.deepEqual(hits, ['p1', 'p2']);
  const usage = await usageRow(user.id);
  // prompt 3 + completion 2 tokens at 2 credits/token = 10 upstream credits.
  assert.equal(usage.status, 'success');
  assert.equal(usage.creditsConsumed, 5);
  assert.equal(usage.upstreamCostCredits, 10, 'must use the fallback pool entry cost');
});

test('1E: a deprecated alias that redirects still fails over (regression)', async () => {
  const hits: string[] = [];
  const upstream = await startRoutedUpstream({ p: '500', f: 'ok' }, hits);

  const deprecatedProvider = await mkProvider(`${upstream.baseUrl}/p`);
  const replacementPrimary = await mkProvider(`${upstream.baseUrl}/p`);
  const replacementFallback = await mkProvider(`${upstream.baseUrl}/f`);

  const replacement = await mkModel(replacementPrimary.id, { fallbackProviderId: replacementFallback.id });
  const deprecated = await mkModel(deprecatedProvider.id, {
    status: 'deprecated',
    replacementModelAlias: replacement.publicModelId,
  });
  const { rawKey } = await mkUser();

  try {
    await withUpstream(upstream, async () => {
      const res = await chat(rawKey, { model: deprecated.publicModelId, messages: userMsg });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('x-morphic-warning') ?? '', /redirected to/);
      assert.equal((await res.json()).choices.length, 1);
    });
  } finally {
    await upstream.close().catch(() => {});
  }

  assert.deepEqual(hits, ['p', 'f'], 'the redirected model must use its own candidates');
});

test('1E: all circuits open returns 503 provider_unavailable with Retry-After and no reservation', async () => {
  const hits: string[] = [];
  const upstream = await startRoutedUpstream({ p: 'ok' }, hits);
  const store = createSpyStore();
  setCircuitStoreForTests(store);

  const provider = await mkProvider(`${upstream.baseUrl}/p`);
  const model = await mkModel(provider.id);
  await store.set(
    failureKey(provider.id, model.providerModelId),
    { state: 'open', openUntil: new Date(Date.now() + 45_000).toISOString(), failures: '5' },
    60_000,
  );
  const { user, rawKey } = await mkUser();

  await withUpstream(upstream, async () => {
    const res = await chat(rawKey, { model: model.publicModelId, messages: userMsg });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, 'provider_unavailable');
    const retryAfter = Number(res.headers.get('retry-after'));
    assert.ok(Number.isInteger(retryAfter));
    assert.ok(retryAfter >= 1 && retryAfter <= 120);
  });

  assert.deepEqual(hits, [], 'no upstream call is made for an open circuit');
  assert.equal((await reservationsFor(user.id)).length, 0, 'no reservation exists yet');
});

test('1E: POOL_ENABLED=false keeps the legacy primary -> fallback path', async () => {
  const hits: string[] = [];
  const upstream = await startRoutedUpstream({ p: '500', f: 'ok', x: 'ok' }, hits);

  const primary = await mkProvider(`${upstream.baseUrl}/p`);
  const fallback = await mkProvider(`${upstream.baseUrl}/f`);
  const pooled = await mkProvider(`${upstream.baseUrl}/x`);
  const model = await mkModel(primary.id, { fallbackProviderId: fallback.id });
  await mkPool(model.id, pooled.id, { providerModelId: `pool/${uid()}`, priority: 1 });
  process.env.POOL_ENABLED = 'false';
  invalidateRouterCache();
  const { rawKey } = await mkUser();

  try {
    await withUpstream(upstream, async () => {
      const res = await chat(rawKey, { model: model.publicModelId, messages: userMsg });
      assert.equal(res.status, 200);
    });
  } finally {
    await upstream.close().catch(() => {});
  }

  assert.deepEqual(hits, ['p', 'f'], 'pool rows are ignored when POOL_ENABLED is false');
});

test('1E: a stream that breaks after the first byte does not fail over', async () => {
  const hits: string[] = [];
  const upstream = await startRoutedUpstream({ p: 'cut-mid-stream', f: 'sse-ok' }, hits);

  const primary = await mkProvider(`${upstream.baseUrl}/p`);
  const fallback = await mkProvider(`${upstream.baseUrl}/f`);
  const model = await mkModel(primary.id, { fallbackProviderId: fallback.id });
  const { user, rawKey } = await mkUser();

  try {
    await withUpstream(upstream, async () => {
      const res = await chat(rawKey, { model: model.publicModelId, stream: true, messages: userMsg });
      assert.equal(res.status, 200);
      const text = await res.text();
      assert.ok(text.includes('ok'), 'the first chunk was delivered');
      assert.match(text, /"message":"upstream provider error"/);
      assert.doesNotMatch(text, /provider_timeout/);
    });
  } finally {
    await upstream.close().catch(() => {});
  }

  assert.deepEqual(hits, ['p'], 'Phase 0.5 owns a break after headers; no second provider');
  assert.equal((await usageRow(user.id)).status, 'partial');
});

test('1E: attempts are collected in order and the 1F alert seam fires on 401', async () => {
  const hits: string[] = [];
  const upstream = await startRoutedUpstream({ p: '401', f: 'ok' }, hits);
  const primary = await mkProvider(`${upstream.baseUrl}/p`);
  const fallback = await mkProvider(`${upstream.baseUrl}/f`);
  const model = await mkModel(primary.id, { fallbackProviderId: fallback.id });
  const { user, apiKeyId } = await mkUser();
  const alerts: ProviderAlertEvent[] = [];

  try {
    const result = await startCompletion({
      auth: { requestId: `p1e-${uid()}`, userId: user.id, apiKeyId },
      publicModelId: model.publicModelId,
      body: { model: model.publicModelId, messages: userMsg },
      wantsStream: false,
      onProviderAlert: (event) => {
        alerts.push(event);
      },
    });

    assert.equal(result.kind, 'success');
    if (result.kind !== 'success') return;
    assert.deepEqual(
      result.attempts.map((attempt) => attempt.outcome),
      ['http_401', 'success'],
    );
    assert.equal(result.attempts[0]?.providerId, primary.id);
    assert.equal(result.attempts[1]?.providerId, fallback.id);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]?.providerId, primary.id);
    assert.equal(alerts[0]?.upstreamStatus, 401);
    assert.equal(alerts[0]?.code, 'provider_auth_failed');

    const usage = (result.sanitized?.json as { usage?: { prompt_tokens?: number; completion_tokens?: number } } | null)
      ?.usage;
    await result.finalize({
      promptTokens: usage?.prompt_tokens ?? result.promptTokens,
      completionTokens: usage?.completion_tokens ?? 0,
      latencyMs: 1,
      streamed: false,
    });
  } finally {
    await upstream.close().catch(() => {});
  }

  assert.deepEqual(hits, ['p', 'f']);
});

test('1E: a model with no usable candidate keeps provider_not_configured', async () => {
  const provider = await mkProvider('http://127.0.0.1:1', { credentialReference: null });
  const model = await mkModel(provider.id);
  const { user, rawKey } = await mkUser();

  const res = await chat(rawKey, { model: model.publicModelId, messages: userMsg });
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.error.code, 'provider_not_configured');
  assert.equal(body.error.message, 'provider credential not configured');
  assert.equal((await reservationsFor(user.id)).length, 0);
});

test('1E: a snapshot that never loaded returns 503 routing_unavailable', async () => {
  setRouterSnapshotLoaderForTests(async () => {
    throw new Error('snapshot unavailable');
  });
  invalidateRouterCache();
  const { user, rawKey } = await mkUser();

  const res = await chat(rawKey, { model: 'some-model', messages: userMsg });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error.code, 'routing_unavailable');
  assert.equal((await reservationsFor(user.id)).length, 0);
});

// ── Pooling 1F: observability ───────────────────────────────────────────────

test('1F: a failover request logs served provider, attempts, reasons, latencies and metrics', async () => {
  const hits: string[] = [];
  const upstream = await startRoutedUpstream({ p: '500', f: 'ok' }, hits);
  const store = createSpyStore();
  setCircuitStoreForTests(store);

  const primary = await mkProvider(`${upstream.baseUrl}/p`);
  const fallback = await mkProvider(`${upstream.baseUrl}/f`);
  const model = await mkModel(primary.id, { fallbackProviderId: fallback.id });
  const { user, rawKey } = await mkUser();

  const captured: Array<{ args: unknown[] }> = [];
  const originalInfo = console.info;
  const originalWarn = console.warn;
  console.info = (...args: unknown[]) => {
    captured.push({ args });
    originalInfo(...args);
  };
  console.warn = (...args: unknown[]) => {
    captured.push({ args });
    originalWarn(...args);
  };

  try {
    await withUpstream(upstream, async () => {
      const res = await chat(rawKey, { model: model.publicModelId, messages: userMsg });
      assert.equal(res.status, 200);
      const text = JSON.stringify(await res.json());
      for (const field of ['servedProviderId', 'servedProviderModelId', 'attemptLatenciesMs', 'failoverReasons']) {
        assert.equal(text.includes(field), false, `${field} must never reach the client`);
      }
      await drainSettlements();
    });
  } finally {
    console.info = originalInfo;
    console.warn = originalWarn;
  }

  const log = await requestLogFor(user.id);
  assert.equal(log.servedProviderId, fallback.id);
  assert.equal(log.servedProviderModelId, model.providerModelId);
  assert.equal(log.attempts, 2);
  assert.deepEqual(log.failoverReasons, ['http_500']);
  assert.equal(log.attemptLatenciesMs?.length, 2);
  assert.ok(log.attemptLatenciesMs?.every((ms) => typeof ms === 'number' && ms >= 0));

  const completion = captured.find((c) => c.args[0] === '[metrics] completion');
  assert.ok(completion, 'a per-request completion metric line is emitted');
  const completionFields = completion.args[1] as Record<string, unknown>;
  assert.equal(completionFields.model, model.publicModelId);
  assert.equal(completionFields.failover, true);
  assert.equal(completionFields.attempts, 2);

  const failoverMetric = captured.find((c) => c.args[0] === '[metrics] failover');
  assert.ok(failoverMetric, 'a failover metric line is emitted');
  assert.deepEqual((failoverMetric.args[1] as Record<string, unknown>).reasons, ['http_500']);

  assert.ok(
    captured.some((c) => c.args[0] === '[metrics] circuit_open'),
    'opening a circuit emits a metric line',
  );
});

test('1F: a single-attempt request has sensible observability defaults', async () => {
  const hits: string[] = [];
  const upstream = await startRoutedUpstream({ p: 'ok' }, hits);
  const provider = await mkProvider(`${upstream.baseUrl}/p`);
  const model = await mkModel(provider.id);
  const { user, rawKey } = await mkUser();

  await withUpstream(upstream, async () => {
    const res = await chat(rawKey, { model: model.publicModelId, messages: userMsg });
    assert.equal(res.status, 200);
    await res.text();
  });

  const log = await requestLogFor(user.id);
  assert.equal(log.servedProviderId, provider.id);
  assert.equal(log.servedProviderModelId, model.providerModelId);
  assert.equal(log.attempts, 1);
  assert.deepEqual(log.failoverReasons, []);
  assert.equal(log.attemptLatenciesMs?.length, 1);
});

const alertRows: Array<{ status: number; alerts: number }> = [
  { status: 401, alerts: 1 },
  { status: 402, alerts: 1 },
  { status: 403, alerts: 1 },
  { status: 404, alerts: 1 },
  { status: 400, alerts: 0 },
  { status: 429, alerts: 0 },
  { status: 500, alerts: 0 },
];

test('1F: the provider alert seam fires only on 401/402/403/404', async () => {
  // One fixture for every status: the mock returns the status carried in the body,
  // and each iteration gets a fresh in-memory circuit store.
  const upstream = await startMockUpstream(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const status = Number((JSON.parse(raw || '{}') as { test_status?: number }).test_status ?? 500);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'mock upstream' }));
  });
  const provider = await mkProvider(upstream.baseUrl);
  const model = await mkModel(provider.id);
  const { user, apiKeyId } = await mkUser();

  try {
    for (const row of alertRows) {
      setCircuitStoreForTests(createSpyStore());
      const alerts: ProviderAlertEvent[] = [];
      const result = await startCompletion({
        auth: { requestId: `p1f-alert-${uid()}`, userId: user.id, apiKeyId },
        publicModelId: model.publicModelId,
        body: { model: model.publicModelId, messages: userMsg, test_status: row.status },
        wantsStream: false,
        onProviderAlert: (event) => {
          alerts.push(event);
        },
      });

      assert.equal(result.kind, 'failure', `status ${row.status} must be a failure`);
      assert.equal(alerts.length, row.alerts, `status ${row.status} alert count`);
      if (row.alerts > 0) {
        assert.equal(alerts[0]?.providerId, provider.id);
        assert.equal(alerts[0]?.upstreamStatus, row.status);
      }
    }
  } finally {
    await upstream.close();
  }
});

const imageMessage = [
  {
    role: 'user',
    content: [
      { type: 'text', text: 'what is this' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    ],
  },
];

const NOTICE = '⚠️ This model cannot see images, so this answer is based on your text only.';

/** A provider that records what it was sent and, when `refuseImages`, rejects any image part. */
async function imageUpstream(seen: string[], refuseImages = false) {
  return startMockUpstream(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const sent = Buffer.concat(chunks).toString();
    seen.push(sent);
    if (refuseImages && sent.includes('image_url')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'No endpoints found that support image input', code: 404 } }));
      return;
    }
    await serveMode(res, JSON.parse(sent).stream ? 'sse-ok' : 'ok', { content: 'the answer' });
  });
}

const tools = [{ type: 'function', function: { name: 'read', parameters: { type: 'object', properties: {} } } }];
const contentOf = async (res: Response) =>
  ((await res.json()) as { choices: { message: { content: string } }[] }).choices[0]!.message.content;

test('vision: a model that cannot read images still answers, without the image and with a notice', async () => {
  const seen: string[] = [];
  const upstream = await imageUpstream(seen);
  const model = await mkModel((await mkProvider(upstream.baseUrl)).id);
  const { rawKey } = await mkUser();

  await withUpstream(upstream, async () => {
    const res = await chat(rawKey, { model: model.publicModelId, messages: imageMessage, tools });
    assert.equal(res.status, 200);
    assert.equal(await contentOf(res), `${NOTICE}\n\nthe answer`);
    assert.ok(!seen[0]!.includes('image_url'), 'the image never reaches a provider that cannot read it');
    assert.ok(seen[0]!.includes('that you cannot see'), 'the model is told an image was there');

    const streamed = await chat(rawKey, { model: model.publicModelId, messages: imageMessage, stream: true });
    assert.equal(streamed.status, 200);
    const text = await streamed.text();
    assert.ok(text.indexOf('This model cannot see images') >= 0, 'the stream carries the notice');
    assert.ok(text.indexOf('This model cannot see images') < text.indexOf('the answer'), 'before the answer');

    const next = await chat(rawKey, {
      model: model.publicModelId,
      messages: [...imageMessage, { role: 'assistant', content: 'the answer' }, { role: 'user', content: 'and now?' }],
    });
    assert.equal(next.status, 200);
    assert.equal(await contentOf(next), 'the answer', 'an image from an earlier turn brings no new notice');
  });
});

test('vision: a model that claims vision gets the image and no notice', async () => {
  const seen: string[] = [];
  const upstream = await imageUpstream(seen);
  const model = await mkModel((await mkProvider(upstream.baseUrl)).id, { capabilities: ['vision'] });
  const { rawKey } = await mkUser();

  await withUpstream(upstream, async () => {
    const res = await chat(rawKey, { model: model.publicModelId, messages: imageMessage });
    assert.equal(await contentOf(res), 'the answer');
    assert.ok(seen[0]!.includes('image_url'));
  });
});

test('vision: a provider refusing the image is retried without it and never takes the model down', async () => {
  const seen: string[] = [];
  const upstream = await imageUpstream(seen, true);
  const model = await mkModel((await mkProvider(upstream.baseUrl)).id, { capabilities: ['vision'] });
  const { rawKey } = await mkUser();

  await withUpstream(upstream, async () => {
    for (let i = 0; i < 6; i += 1) {
      const res = await chat(rawKey, { model: model.publicModelId, messages: imageMessage });
      assert.equal(res.status, 200, `image request ${i + 1}`);
      assert.equal(await contentOf(res), `${NOTICE}\n\nthe answer`);
    }
    assert.equal(seen.length, 12, 'one refused call and one retry each time');
    const text = await chat(rawKey, { model: model.publicModelId, messages: userMsg });
    assert.equal(text.status, 200, 'the circuit stayed closed');
  });
});

test('vision: when the only vision entry fails, a text-only entry answers with a notice', async () => {
  process.env.POOL_ENABLED = 'true';
  const hits: string[] = [];
  const upstream = await startRoutedUpstream({ eyes: '500', blind: 'ok' }, hits);
  const eyes = await mkProvider(`${upstream.baseUrl}/eyes`);
  const blind = await mkProvider(`${upstream.baseUrl}/blind`);
  const model = await mkModel(eyes.id, { capabilities: ['vision'] });
  await mkPool(model.id, eyes.id, { providerModelId: 'm-eyes', priority: 1, supportsVision: true });
  await mkPool(model.id, blind.id, { providerModelId: 'm-blind', priority: 1 });
  const { rawKey } = await mkUser();

  await withUpstream(upstream, async () => {
    for (let i = 0; i < 3; i += 1) {
      const res = await chat(rawKey, { model: model.publicModelId, messages: imageMessage });
      assert.equal(res.status, 200);
      assert.ok((await contentOf(res)).startsWith(NOTICE));
    }
    assert.equal(hits[0], 'eyes', 'the entry that reads images is tried first');
  });
});

test('vision: after the image is dropped, an unreported prompt is estimated from what was sent', async () => {
  const upstream = await startMockUpstream(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const refused = Buffer.concat(chunks).toString().includes('image_url');
    res.writeHead(refused ? 404 : 200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify(
        refused
          ? { error: { message: 'No endpoints found that support image input' } }
          : { choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] },
      ),
    );
  });
  const model = await mkModel((await mkProvider(upstream.baseUrl)).id, { capabilities: ['vision'] });
  const { user, rawKey } = await mkUser();
  const big = [
    { role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${'A'.repeat(6000)}` } }] },
  ];

  await withUpstream(upstream, async () => {
    const res = await chat(rawKey, { model: model.publicModelId, messages: big });
    assert.equal(res.status, 200);
    await drainSettlements();
    const usage = await usageRow(user.id);
    assert.ok(usage.promptTokens < 200, `billed for the note, not the image bytes: ${usage.promptTokens}`);
  });
});

test('a failing provider answers 503, never 502 or 504, with a plain message', async () => {
  const upstream = await startMockUpstream(async (_req, res) => {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'secret internal detail' } }));
  });
  const model = await mkModel((await mkProvider(upstream.baseUrl)).id);
  const { rawKey } = await mkUser();

  await withUpstream(upstream, async () => {
    const res = await chat(rawKey, { model: model.publicModelId, messages: userMsg });
    assert.equal(res.status, 503);
    const body = (await res.json()) as { error: { message: string; code: string } };
    assert.equal(body.error.message, 'The model is temporarily unavailable. Please retry.');
    assert.equal(body.error.code, 'provider_error');
  });
});

// ── Phase 2: pool alias routing and no-loss rules ────────────────────────────

test('Phase2: pool slug serves a pool plan at pool price, sets default output cap and served header', async () => {
  let forwarded: Record<string, unknown> | null = null;
  const upstream = await startMockUpstream(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    forwarded = JSON.parse(raw) as Record<string, unknown>;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(okCompletionBody('pool-ok')));
  });
  const provider = await mkProvider(upstream.baseUrl);
  const pool = await mkModelPool();
  const member = await mkModel(provider.id, { poolId: pool.id, cost: 200_000 });
  await mkPool(member.id, provider.id, { providerModelId: 'up/pool-ok', priority: 1 });
  const { user, rawKey } = await mkUser(1_000_000);

  const res = await withUpstream(upstream, async () =>
    chat(rawKey, { model: pool.slug, messages: userMsg }),
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-morphic-served-model'), member.publicModelId);
  const body = (await res.json()) as { model: string };
  assert.equal(body.model, pool.slug, 'response model is what the client sent');
  assert.equal(forwarded!.max_tokens, 8192, 'pool request sets the reserved output cap even when the client sent none');

  await drainSettlements();
  const [usage] = await db.select().from(s.usageRecords).where(eq(s.usageRecords.userId, user.id));
  assert.equal(usage!.status, 'success');
  assert.equal(usage!.creditsConsumed, 5);
  assert.equal(usage!.upstreamCostCredits, 2);
  assert.equal(usage!.modelId, member.id);
  assert.equal(usage!.providerId, provider.id);
  assert.equal(usage!.poolId, pool.id);
});

test('Phase2: pool failover moves to another member and writes served model, provider and pool', async () => {
  const hits: string[] = [];
  const upstream = await startMockUpstream(async (req, res) => {
    const prefix = new URL(req.url ?? '/', 'http://mock').pathname.split('/')[1] ?? 'a';
    hits.push(prefix);
    if (hits.length === 1) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'mock upstream' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(okCompletionBody('pool-fallback')));
  });
  const providerA = await mkProvider(`${upstream.baseUrl}/a`);
  const providerB = await mkProvider(`${upstream.baseUrl}/b`);
  const pool = await mkModelPool();
  const modelA = await mkModel(providerA.id, { poolId: pool.id, cost: 200_000 });
  const modelB = await mkModel(providerB.id, { poolId: pool.id, cost: 200_000 });
  await mkPool(modelA.id, providerA.id, { providerModelId: 'up/a', priority: 1 });
  await mkPool(modelB.id, providerB.id, { providerModelId: 'up/b', priority: 1 });
  const { user, rawKey } = await mkUser(1_000_000);

  await withUpstream(upstream, async () => {
    const res = await chat(rawKey, { model: pool.slug, messages: userMsg });
    assert.equal(res.status, 200);
    assert.match(await res.text(), /pool-fallback/);
  });

  assert.equal(hits.length, 2, 'the failed member is followed by the other member');
  const firstWasA = hits[0] === 'a';
  const servedProvider = firstWasA ? providerB : providerA;
  const servedModel = firstWasA ? modelB : modelA;
  await drainSettlements();
  const [usage] = await db.select().from(s.usageRecords).where(eq(s.usageRecords.userId, user.id));
  assert.equal(usage!.status, 'success');
  assert.equal(usage!.creditsConsumed, 5, 'pool price is used for settlement');
  assert.equal(usage!.modelId, servedModel.id);
  assert.equal(usage!.providerId, servedProvider.id);
  assert.equal(usage!.poolId, pool.id);
});

test('Phase2: pool requests never dispatch speculatively', async () => {
  let hits = 0;
  const upstream = await startMockUpstream(async (_req, res) => {
    hits += 1;
    await serveMode(res, 'ok');
  });
  const provider = await mkProvider(upstream.baseUrl);
  const pool = await mkModelPool();
  const model = await mkModel(provider.id, { poolId: pool.id, cost: 200_000 });
  await mkPool(model.id, provider.id, { providerModelId: 'up/pool-spec', priority: 1 });
  const { user, rawKey } = await mkUser(1_000_000);

  try {
    const warm = await chat(rawKey, { model: model.publicModelId, messages: userMsg });
    assert.equal(warm.status, 200);
    await warm.text();
    await drainSettlements();
    await grantCredits({
      userId: user.id,
      amount: -(await getBalance(user.id)),
      entryType: 'admin_adjustment',
      reference: 'drain-pool-spec',
    });
    const before = hits;
    const refused = await chat(rawKey, { model: pool.slug, messages: userMsg });
    assert.equal(refused.status, 402);
    assert.equal(hits, before, 'the pool request is refused before any upstream dispatch');
  } finally {
    await upstream.close().catch(() => {});
  }
});

test('Phase2: model-bound unlimited pass cannot fund a pool request; a model-agnostic pack can', async () => {
  let hits = 0;
  const upstream = await startMockUpstream(async (_req, res) => {
    hits += 1;
    await serveMode(res, 'ok');
  });
  const provider = await mkProvider(upstream.baseUrl);
  const pool = await mkModelPool();
  const model = await mkModel(provider.id, { poolId: pool.id, cost: 200_000 });
  await mkPool(model.id, provider.id, { providerModelId: 'up/pool-fund', priority: 1 });
  const { user, rawKey } = await mkUser(0);
  await grantEntitlement({
    userId: user.id,
    allowance: 1_000_000,
    modelId: model.id,
    durationHours: 24,
    source: 'admin',
    unlimited: true,
  });

  try {
    const refused = await chat(rawKey, { model: pool.slug, messages: userMsg });
    assert.equal(refused.status, 402);
    assert.equal(hits, 0, 'the model-bound pass does not fund the pool');

    await grantEntitlement({
      userId: user.id,
      allowance: 1_000_000,
      modelId: null,
      durationHours: 24,
      source: 'admin',
      unlimited: false,
    });
    const ok = await chat(rawKey, { model: pool.slug, messages: userMsg });
    assert.equal(ok.status, 200);
    await ok.text();
    assert.equal(hits, 1);
    await drainSettlements();
    const [usage] = await db.select().from(s.usageRecords).where(eq(s.usageRecords.userId, user.id));
    assert.equal(usage!.creditsConsumed, 5);
    assert.equal(usage!.poolId, pool.id);
  } finally {
    await upstream.close().catch(() => {});
  }
});

test('Phase2: image allowance raises the reservation and a vision member without allowance gets images stripped', async () => {
  const seenBodies: string[] = [];
  const upstream = await startMockUpstream(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    seenBodies.push(raw);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(okCompletionBody('vision-ok')));
  });
  const provider = await mkProvider(upstream.baseUrl);
  const allowedPool = await mkModelPool();
  const allowedModel = await mkModel(provider.id, {
    poolId: allowedPool.id,
    cost: 200_000,
    imageTokenAllowance: 5000,
  });
  await mkPool(allowedModel.id, provider.id, {
    providerModelId: 'up/pool-vision-allowed',
    priority: 1,
    supportsVision: true,
  });
  const noAllowancePool = await mkModelPool();
  const noAllowanceModel = await mkModel(provider.id, {
    poolId: noAllowancePool.id,
    cost: 200_000,
    imageTokenAllowance: null,
  });
  await mkPool(noAllowanceModel.id, provider.id, {
    providerModelId: 'up/pool-vision-none',
    priority: 1,
    supportsVision: true,
  });
  const { user: allowedUser, rawKey: allowedKey } = await mkUser(1_000_000);
  const { user: textUser, rawKey: textKey } = await mkUser(1_000_000);
  const imageMessages = [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'describe' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,BBBB' } },
      ],
    },
  ];

  try {
    const allowedRes = await chat(allowedKey, { model: allowedPool.slug, messages: imageMessages });
    assert.equal(allowedRes.status, 200);
    await allowedRes.text();
    const textRes = await chat(textKey, { model: noAllowancePool.slug, messages: imageMessages });
    assert.equal(textRes.status, 200);
    const textBody = (await textRes.json()) as { choices: { message: { content: string } }[] };
    assert.match(textBody.choices[0]!.message.content, /This model cannot see images/);
    await drainSettlements();

    assert.ok(seenBodies[0]!.includes('image_url'), 'the allowed vision member gets the images');
    assert.ok(!seenBodies[1]!.includes('image_url'), 'the member without an allowance gets text-only notes');
    const allowedReservations = await reservationsFor(allowedUser.id);
    const textReservations = await reservationsFor(textUser.id);
    assert.ok(
      allowedReservations[0]!.estimatedCredits > textReservations[0]!.estimatedCredits + 5_000,
      'the reservation includes image count * allowance',
    );
  } finally {
    await upstream.close().catch(() => {});
  }
});

test('Phase2: pool prompt too long is 400; a pool with no eligible member is 503 provider_not_configured', async () => {
  let hits = 0;
  const upstream = await startMockUpstream(async (_req, res) => {
    hits += 1;
    await serveMode(res, 'ok');
  });
  const provider = await mkProvider(upstream.baseUrl);
  const tooLongPool = await mkModelPool();
  const tooLongMember = await mkModel(provider.id, {
    poolId: tooLongPool.id,
    cost: 200_000,
    contextLength: 1024,
  });
  await mkPool(tooLongMember.id, provider.id, { providerModelId: 'up/pool-long', priority: 1 });
  const noCostPool = await mkModelPool();
  const noCostMember = await mkModel(provider.id, { poolId: noCostPool.id, cost: null });
  await mkPool(noCostMember.id, provider.id, { providerModelId: 'up/pool-nocost', priority: 1 });
  const { rawKey } = await mkUser(1_000_000);

  try {
    const tooLongRes = await chat(rawKey, {
      model: tooLongPool.slug,
      messages: [{ role: 'user', content: 'a'.repeat(6000) }],
    });
    assert.equal(tooLongRes.status, 400);
    const tooLongBody = (await tooLongRes.json()) as { error: { type: string; code: string; message: string } };
    assert.equal(tooLongBody.error.type, 'invalid_request_error');
    assert.equal(tooLongBody.error.code, 'prompt_too_long');
    assert.match(tooLongBody.error.message, /too long/i);

    const noCostRes = await chat(rawKey, { model: noCostPool.slug, messages: userMsg });
    assert.equal(noCostRes.status, 503);
    assert.equal(noCostRes.headers.get('retry-after'), null);
    const noCostBody = (await noCostRes.json()) as { error: { type: string; code: string } };
    assert.equal(noCostBody.error.type, 'server_error');
    assert.equal(noCostBody.error.code, 'provider_not_configured');
    assert.equal(hits, 0);
  } finally {
    await upstream.close().catch(() => {});
  }
});

test('Phase2: refunded broken pool stream with known output still records upstream cost (charge 0)', async () => {
  const hits: string[] = [];
  const upstream = await startRoutedUpstream({ p: 'cut-mid-stream' }, hits);
  const provider = await mkProvider(`${upstream.baseUrl}/p`);
  const pool = await mkModelPool();
  const member = await mkModel(provider.id, { poolId: pool.id, cost: 200_000 });
  await mkPool(member.id, provider.id, { providerModelId: 'up/pool-break', priority: 1 });
  const { user, rawKey } = await mkUser(1_000_000);
  process.env.PARTIAL_BILLING_UPSTREAM_BREAK = 'refund';
  try {
    await withUpstream(upstream, async () => {
      const res = await chat(rawKey, { model: pool.slug, stream: true, messages: userMsg });
      assert.equal(res.status, 200);
      await res.text();
    });
  } finally {
    delete process.env.PARTIAL_BILLING_UPSTREAM_BREAK;
  }

  await drainSettlements();
  const [usage] = await db.select().from(s.usageRecords).where(eq(s.usageRecords.userId, user.id));
  assert.equal(usage!.status, 'error');
  assert.equal(usage!.creditsConsumed, 0, 'refunded broken stream charges nothing');
  assert.ok((usage!.upstreamCostCredits ?? 0) > 0, 'known output tokens still record upstream cost');
  assert.equal(usage!.poolId, pool.id);
  assert.equal(usage!.modelId, member.id);
});

test('Phase2: pool request through /v1/responses exposes served-model header and requested model', async () => {
  const upstream = await startMockUpstream(async (_req, res) => {
    await serveMode(res, 'ok', { content: 'resp-pool-ok' });
  });
  const provider = await mkProvider(upstream.baseUrl);
  const pool = await mkModelPool();
  const member = await mkModel(provider.id, { poolId: pool.id, cost: 200_000 });
  await mkPool(member.id, provider.id, { providerModelId: 'up/pool-resp', priority: 1 });
  const { user, rawKey } = await mkUser(1_000_000);

  const res = await withUpstream(upstream, async () =>
    responses(rawKey, { model: pool.slug, input: 'hi' }),
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-morphic-served-model'), member.publicModelId);
  const body = (await res.json()) as { model: string };
  assert.equal(body.model, pool.slug);
  await drainSettlements();
  const [usage] = await db.select().from(s.usageRecords).where(eq(s.usageRecords.userId, user.id));
  assert.equal(usage!.poolId, pool.id);
  assert.equal(usage!.modelId, member.id);
});

test('Phase2: /v1/models and /v1/models/:id list routable pools with type, pricing and smallest member context', async () => {
  const upstream = await startMockUpstream(async (_req, res) => {
    await serveMode(res, 'ok');
  });
  const provider = await mkProvider(upstream.baseUrl);
  const pool = await mkModelPool({ inputCreditsPer1m: 1_500_000, outputCreditsPer1m: 2_500_000 });
  const small = await mkModel(provider.id, { poolId: pool.id, cost: 200_000, contextLength: 4096 });
  const large = await mkModel(provider.id, { poolId: pool.id, cost: 200_000, contextLength: 16384 });
  await mkPool(small.id, provider.id, { providerModelId: 'up/models-small', priority: 1 });
  await mkPool(large.id, provider.id, { providerModelId: 'up/models-large', priority: 1 });
  const standalone = await mkModel(provider.id, { cost: 200_000 });
  const { rawKey } = await mkUser(1_000_000);

  try {
    const res = await app.request('/v1/models', { headers: { Authorization: `Bearer ${rawKey}` } });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      data: Array<{
        id: string;
        type: string;
        pricing: { input_credits_per_1m: number; output_credits_per_1m: number };
        context_length: number;
      }>;
    };
    const poolEntry = body.data.find((entry) => entry.id === pool.slug);
    assert.ok(poolEntry, 'pool slug is listed');
    assert.equal(poolEntry.type, 'pool');
    assert.deepEqual(poolEntry.pricing, { input_credits_per_1m: 1_500_000, output_credits_per_1m: 2_500_000 });
    assert.equal(poolEntry.context_length, 4096, 'pool list context is the smallest eligible member');

    const modelEntry = body.data.find((entry) => entry.id === standalone.publicModelId);
    assert.ok(modelEntry, 'model is listed');
    assert.equal(modelEntry.type, 'model');
    assert.deepEqual(modelEntry.pricing, { input_credits_per_1m: 1_000_000, output_credits_per_1m: 1_000_000 });

    const getRes = await app.request(`/v1/models/${pool.slug}`, { headers: { Authorization: `Bearer ${rawKey}` } });
    assert.equal(getRes.status, 200);
    const getBody = (await getRes.json()) as typeof poolEntry;
    assert.equal(getBody.id, pool.slug);
    assert.equal(getBody.type, 'pool');
    assert.deepEqual(getBody.pricing, poolEntry.pricing);
    assert.equal(getBody.context_length, 4096);
  } finally {
    await upstream.close().catch(() => {});
  }
});

test('Phase2: pool tools request where every cost-eligible member lacks tools returns 400 unsupported_capability', async () => {
  let hits = 0;
  const upstream = await startMockUpstream(async (_req, res) => {
    hits += 1;
    await serveMode(res, 'ok');
  });
  const provider = await mkProvider(upstream.baseUrl);
  const pool = await mkModelPool();
  const member = await mkModel(provider.id, { poolId: pool.id, cost: 200_000 });
  await mkPool(member.id, provider.id, {
    providerModelId: 'up/pool-no-tools',
    priority: 1,
    supportsTools: false,
  });
  const { rawKey } = await mkUser(1_000_000);
  const tools = [{ type: 'function', function: { name: 'read', parameters: { type: 'object', properties: {} } } }];

  try {
    const res = await chat(rawKey, { model: pool.slug, messages: userMsg, tools });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: { type: string; code: string; message: string } };
    assert.equal(body.error.type, 'invalid_request_error');
    assert.equal(body.error.code, 'unsupported_capability');
    assert.match(body.error.message, /does not support tools/);
    assert.equal(hits, 0);
  } finally {
    await upstream.close().catch(() => {});
  }
});

// ── Phase 3: cached input rate ────────────────────────────────────────────────

function cachedCompletionBody(cachedTokens: number) {
  return {
    id: 'mock-cached',
    object: 'chat.completion',
    model: 'upstream/internal-model',
    choices: [{ index: 0, message: { role: 'assistant', content: 'cached ok' }, finish_reason: 'stop' }],
    usage: {
      prompt_tokens: 100,
      completion_tokens: 50,
      total_tokens: 150,
      prompt_tokens_details: { cached_tokens: cachedTokens },
    },
  };
}

test('Phase3: chat non-stream bills cached input at the cached rate, stores cached_tokens and uses cached upstream cost', async () => {
  const upstream = await startMockUpstream(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(cachedCompletionBody(80)));
  });
  const provider = await mkProvider(upstream.baseUrl);
  // Sell: input 1M, cached 0.5M, output 1M. Cost: input/output 0.2M, cached 0.1M.
  // 20 uncached input * 1M = 20; 80 cached * 0.5M = 40; 50 output * 1M = 50 -> charge 110.
  // Upstream: 20*0.2M=4; 80*0.1M=8; 50*0.2M=10 -> 22.
  const model = await mkModel(provider.id, {
    cachedPrice: 500_000,
    cost: 200_000,
    providerCostCached: 100_000,
  });
  const { user, rawKey } = await mkUser();

  await withUpstream(upstream, async () => {
    const res = await chat(rawKey, { model: model.publicModelId, messages: userMsg });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      usage?: { prompt_tokens_details?: { cached_tokens?: number } };
    };
    assert.equal(body.usage?.prompt_tokens_details?.cached_tokens, 80);
  });

  await drainSettlements();
  const usage = await usageRow(user.id);
  assert.equal(usage.promptTokens, 100);
  assert.equal(usage.cachedTokens, 80);
  assert.equal(usage.completionTokens, 50);
  assert.equal(usage.creditsConsumed, 110);
  assert.equal(usage.upstreamCostCredits, 22);
});

test('Phase3: chat stream bills cached input at the cached rate and stores cached_tokens', async () => {
  const upstream = await startMockUpstream(async (_req, res) => {
    openSse(res);
    writeSse(res, contentChunk('cached stream'));
    writeSse(res, {
      choices: [],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 50,
        prompt_tokens_details: { cached_tokens: 80 },
      },
    });
    endSse(res);
  });
  const provider = await mkProvider(upstream.baseUrl);
  const model = await mkModel(provider.id, {
    cachedPrice: 500_000,
    cost: 200_000,
    providerCostCached: 100_000,
  });
  const { user, rawKey } = await mkUser();

  await withUpstream(upstream, async () => {
    const res = await chat(rawKey, {
      model: model.publicModelId,
      messages: userMsg,
      stream: true,
      stream_options: { include_usage: true },
    });
    assert.equal(res.status, 200);
    await res.text();
  });

  await drainSettlements();
  const usage = await usageRow(user.id);
  assert.equal(usage.promptTokens, 100);
  assert.equal(usage.cachedTokens, 80);
  assert.equal(usage.completionTokens, 50);
  assert.equal(usage.creditsConsumed, 110);
  assert.equal(usage.upstreamCostCredits, 22);
});

test('Phase3: null cached sell rate bills exactly as today (one ceiling, two cached tokens case)', async () => {
  const upstream = await startMockUpstream(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'mock-null-cache',
        object: 'chat.completion',
        model: 'upstream/internal-model',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: 2,
          completion_tokens: 0,
          prompt_tokens_details: { cached_tokens: 1 },
        },
      }),
    );
  });
  const provider = await mkProvider(upstream.baseUrl);
  // Two ceilings add 1 here: ceil(1*1000001/1e6) + ceil(1*1000001/1e6) = 2 + 2 = 4,
  // while one ceiling over 2 tokens is ceil(2.000002) = 3 (today's charge with null cached rate).
  const model = await mkModel(provider.id, { inputPrice: 1_000_001, outputPrice: 1_000_000, cachedPrice: null });
  const { user, rawKey } = await mkUser();

  await withUpstream(upstream, async () => {
    const res = await chat(rawKey, { model: model.publicModelId, messages: userMsg });
    assert.equal(res.status, 200);
    await res.text();
  });

  await drainSettlements();
  const usage = await usageRow(user.id);
  assert.equal(usage.cachedTokens, 1);
  assert.equal(usage.creditsConsumed, 3);
});

test('Phase3: /v1/responses reports cached tokens from chat usage', async () => {
  const upstream = await startMockUpstream(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(cachedCompletionBody(80)));
  });
  const provider = await mkProvider(upstream.baseUrl);
  const model = await mkModel(provider.id, {
    cachedPrice: 500_000,
    cost: 200_000,
    providerCostCached: 100_000,
  });
  const { user, rawKey } = await mkUser();

  await withUpstream(upstream, async () => {
    const res = await responses(rawKey, { model: model.publicModelId, input: 'hi' });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      usage?: {
        input_tokens?: number;
        input_tokens_details?: { cached_tokens?: number };
        output_tokens?: number;
      };
    };
    assert.equal(body.usage?.input_tokens, 100);
    assert.equal(body.usage?.input_tokens_details?.cached_tokens, 80);
    assert.equal(body.usage?.output_tokens, 50);
  });

  await drainSettlements();
  const usage = await usageRow(user.id);
  assert.equal(usage.cachedTokens, 80);
  assert.equal(usage.creditsConsumed, 110);
});


// ── Phase 4: share cap and sticky routing ─────────────────────────────────────

const requestWithHeaders = (
  path: string,
  key: string,
  body: unknown,
  extraHeaders: Record<string, string> = {},
) =>
  app.request(path, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });

test('Phase4: same X-Session-Id hits the same member on a second chat request', async () => {
  const store = createMemoryPoolStateStore();
  setPoolStateStoreForTests(store);
  try {
    const upstream = await startMockUpstream(async (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(okCompletionBody('sticky-ok')));
    });
    const providerA = await mkProvider(`${upstream.baseUrl}/a`);
    const providerB = await mkProvider(`${upstream.baseUrl}/b`);
    const pool = await mkModelPool();
    const modelA = await mkModel(providerA.id, { poolId: pool.id, cost: 200_000 });
    const modelB = await mkModel(providerB.id, { poolId: pool.id, cost: 200_000 });
    await mkPool(modelA.id, providerA.id, { providerModelId: 'up/p4-a', priority: 1 });
    await mkPool(modelB.id, providerB.id, { providerModelId: 'up/p4-b', priority: 1 });
    const { rawKey, apiKeyId } = await mkUser();
    const sessionId = 'p4-session-sticky';
    const originalRandom = Math.random;

    try {
      await withUpstream(upstream, async () => {
        Math.random = () => 0;
        const first = await requestWithHeaders(
          '/v1/chat/completions',
          rawKey,
          { model: pool.slug, messages: userMsg },
          { 'x-session-id': sessionId },
        );
        assert.equal(first.status, 200);
        const firstServed = first.headers.get('x-morphic-served-model');
        assert.ok(firstServed);
        await first.text();
        await drainSettlements();

        Math.random = () => 0.99;
        const second = await requestWithHeaders(
          '/v1/chat/completions',
          rawKey,
          { model: pool.slug, messages: userMsg },
          { 'x-session-id': sessionId },
        );
        assert.equal(second.status, 200);
        assert.equal(second.headers.get('x-morphic-served-model'), firstServed);
        await second.text();
      });
    } finally {
      Math.random = originalRandom;
    }

    const stickyKey = buildPoolStickyKey({ poolId: pool.id, apiKeyId, sessionId })!;
    const stored = await readStickyModel(stickyKey);
    assert.ok(stored === modelA.id || stored === modelB.id);
  } finally {
    setPoolStateStoreForTests(null);
  }
});

test('Phase4: failover rewrites sticky to the served member', async () => {
  const store = createMemoryPoolStateStore();
  setPoolStateStoreForTests(store);
  try {
    const upstream = await startMockUpstream(async (req, res) => {
      const prefix = new URL(req.url ?? '/', 'http://mock').pathname.split('/')[1] ?? 'a';
      if (prefix === 'a') {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'mock upstream' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(okCompletionBody('failover-ok')));
    });
    const providerA = await mkProvider(`${upstream.baseUrl}/a`);
    const providerB = await mkProvider(`${upstream.baseUrl}/b`);
    const pool = await mkModelPool();
    const modelA = await mkModel(providerA.id, { poolId: pool.id, cost: 200_000 });
    const modelB = await mkModel(providerB.id, { poolId: pool.id, cost: 200_000 });
    await mkPool(modelA.id, providerA.id, { providerModelId: 'up/p4-fa', priority: 1 });
    await mkPool(modelB.id, providerB.id, { providerModelId: 'up/p4-fb', priority: 1 });
    const { rawKey, apiKeyId } = await mkUser();
    const sessionId = 'p4-session-failover';
    const stickyKey = buildPoolStickyKey({ poolId: pool.id, apiKeyId, sessionId })!;
    await writeStickyModel(stickyKey, modelA.id, 60);

    await withUpstream(upstream, async () => {
      const res = await requestWithHeaders(
        '/v1/chat/completions',
        rawKey,
        { model: pool.slug, messages: userMsg },
        { 'x-session-id': sessionId },
      );
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-morphic-served-model'), modelB.publicModelId);
      await res.text();
    });
    await drainSettlements();
    assert.equal(await readStickyModel(stickyKey), modelB.id);
  } finally {
    setPoolStateStoreForTests(null);
  }
});

test('Phase4: X-Session-Id reaches the internal chat call through /v1/responses', async () => {
  const store = createMemoryPoolStateStore();
  setPoolStateStoreForTests(store);
  try {
    const upstream = await startMockUpstream(async (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(okCompletionBody('responses-sticky')));
    });
    const providerA = await mkProvider(`${upstream.baseUrl}/a`);
    const providerB = await mkProvider(`${upstream.baseUrl}/b`);
    const pool = await mkModelPool();
    const modelA = await mkModel(providerA.id, { poolId: pool.id, cost: 200_000 });
    const modelB = await mkModel(providerB.id, { poolId: pool.id, cost: 200_000 });
    await mkPool(modelA.id, providerA.id, { providerModelId: 'up/p4-ra', priority: 1 });
    await mkPool(modelB.id, providerB.id, { providerModelId: 'up/p4-rb', priority: 1 });
    const { rawKey, apiKeyId } = await mkUser();
    const sessionId = 'p4-session-responses';
    const sessionKey = buildPoolStickyKey({ poolId: pool.id, apiKeyId, sessionId })!;
    const promptKey = buildPoolStickyKey({ poolId: pool.id, apiKeyId, systemText: '', userText: 'hi' })!;
    const originalRandom = Math.random;

    try {
      await withUpstream(upstream, async () => {
        Math.random = () => 0;
        const direct = await requestWithHeaders(
          '/v1/chat/completions',
          rawKey,
          { model: pool.slug, messages: [{ role: 'user', content: 'hi' }] },
          { 'x-session-id': sessionId },
        );
        assert.equal(direct.status, 200);
        const served = direct.headers.get('x-morphic-served-model');
        assert.ok(served);
        await direct.text();
        await drainSettlements();

        Math.random = () => 0.99;
        const res = await requestWithHeaders(
          '/v1/responses',
          rawKey,
          { model: pool.slug, input: 'hi' },
          { 'x-session-id': sessionId },
        );
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('x-morphic-served-model'), served);
        await res.text();
        await drainSettlements();
      });
    } finally {
      Math.random = originalRandom;
    }

    assert.ok(await readStickyModel(sessionKey));
    assert.equal(await readStickyModel(promptKey), null, 'X-Session-Id must suppress the prompt-based sticky key');
  } finally {
    setPoolStateStoreForTests(null);
  }
});

test('Phase4: share counters increment only on successful (or partial) serves', async () => {
  const store = createMemoryPoolStateStore();
  setPoolStateStoreForTests(store);
  try {
    let requests = 0;
    const upstream = await startMockUpstream(async (_req, res) => {
      requests += 1;
      if (requests === 1) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(okCompletionBody('counted-ok')));
        return;
      }
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'mock upstream' }));
    });
    const provider = await mkProvider(upstream.baseUrl);
    const pool = await mkModelPool();
    const model = await mkModel(provider.id, { poolId: pool.id, cost: 200_000 });
    await mkPool(model.id, provider.id, { providerModelId: 'up/p4-count', priority: 1 });
    const { rawKey } = await mkUser();

    await withUpstream(upstream, async () => {
      const ok = await chat(rawKey, { model: pool.slug, messages: userMsg });
      assert.equal(ok.status, 200);
      await ok.text();
      await drainSettlements();
      let counts = await readPoolShareCounts({
        poolId: pool.id,
        modelIds: [model.id],
        shareWindowMinutes: pool.shareWindowMinutes,
      });
      assert.equal(counts.total, 1);
      assert.equal(counts.byModel[model.id], 1);

      const failed = await chat(rawKey, { model: pool.slug, messages: userMsg });
      assert.notEqual(failed.status, 200);
      await failed.text();
      await drainSettlements();
      counts = await readPoolShareCounts({
        poolId: pool.id,
        modelIds: [model.id],
        shareWindowMinutes: pool.shareWindowMinutes,
      });
      assert.equal(counts.total, 1);
      assert.equal(counts.byModel[model.id], 1);
    });
  } finally {
    setPoolStateStoreForTests(null);
  }
});


// ── Phase 5: reported charge equals stored credits_consumed ───────────────────

const phase5SsePayloads = (text: string): Record<string, unknown>[] =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice('data:'.length).trim())
    .filter((payload) => payload !== '' && payload !== '[DONE]')
    .map((payload) => JSON.parse(payload) as Record<string, unknown>);

const phase5CachedSse = async (_req: unknown, res: Parameters<Parameters<typeof startMockUpstream>[0]>[1]) => {
  openSse(res);
  writeSse(res, contentChunk('p5 cached stream'));
  writeSse(res, {
    choices: [],
    usage: {
      prompt_tokens: 100,
      completion_tokens: 50,
      prompt_tokens_details: { cached_tokens: 80 },
    },
  });
  endSse(res);
};

test('Phase5: chat non-stream reports charge_credits and X-Morphic-Charge matching usage_records (model, pool, cached, unlimited)', async () => {
  const upstream = await startMockUpstream(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(cachedCompletionBody(80)));
  });
  const provider = await mkProvider(upstream.baseUrl);
  const cachedModel = await mkModel(provider.id, {
    cachedPrice: 500_000,
    cost: 200_000,
    providerCostCached: 100_000,
  });
  const pool = await mkModelPool({
    inputCreditsPer1m: 1_000_000,
    outputCreditsPer1m: 1_000_000,
    cachedInputCreditsPer1m: 500_000,
  });
  const poolProvider = await mkProvider(upstream.baseUrl);
  const member = await mkModel(poolProvider.id, {
    poolId: pool.id,
    cost: 200_000,
    providerCostCached: 100_000,
  });
  await mkPool(member.id, poolProvider.id, { providerModelId: 'up/p5-chat-ns', priority: 1 });
  const unlimitedProvider = await mkProvider(upstream.baseUrl);
  const unlimitedModel = await mkModel(unlimitedProvider.id, { cachedPrice: 500_000 });

  try {
    await withUpstream(upstream, async () => {
      const cases: Array<{
        label: string;
        requestedModel: string;
        expected: number;
        unlimited?: boolean;
        poolId?: string;
      }> = [
        { label: 'model cached', requestedModel: cachedModel.publicModelId, expected: 110 },
        { label: 'pool cached', requestedModel: pool.slug, expected: 110, poolId: pool.id },
        { label: 'unlimited pass', requestedModel: unlimitedModel.publicModelId, expected: 0, unlimited: true },
      ];
      for (const item of cases) {
        const { user, rawKey } = await mkUser(item.unlimited ? 0 : 1_000_000);
        if (item.unlimited) {
          await grantEntitlement({
            userId: user.id,
            allowance: 1_000_000,
            modelId: unlimitedModel.id,
            durationHours: 24,
            source: 'admin',
            unlimited: true,
          });
        }
        const res = await chat(rawKey, { model: item.requestedModel, messages: userMsg });
        assert.equal(res.status, 200, item.label);
        const body = (await res.json()) as { usage?: { charge_credits?: number } };
        const charge = body.usage?.charge_credits;
        assert.equal(typeof charge, 'number', `${item.label}: usage.charge_credits`);
        assert.equal(charge, item.expected, item.label);
        assert.equal(res.headers.get('x-morphic-charge'), String(charge), `${item.label}: header`);
        await drainSettlements();
        const usage = await usageRow(user.id);
        assert.equal(usage.creditsConsumed, charge, `${item.label}: reported equals stored`);
        if (item.poolId) assert.equal(usage.poolId, item.poolId);
      }
    });
  } finally {
    await upstream.close().catch(() => {});
  }
});

test('Phase5: chat non-stream without upstream usage attaches usage with finalize counts and charge', async () => {
  const upstream = await startMockUpstream(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'p5-no-usage',
        object: 'chat.completion',
        model: 'upstream/internal-model',
        choices: [{ index: 0, message: { role: 'assistant', content: 'no usage body' }, finish_reason: 'stop' }],
      }),
    );
  });
  const provider = await mkProvider(upstream.baseUrl);
  const model = await mkModel(provider.id);
  try {
    await withUpstream(upstream, async () => {
      const { user, rawKey } = await mkUser(1_000_000);
      const res = await chat(rawKey, { model: model.publicModelId, messages: userMsg });
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          total_tokens?: number;
          charge_credits?: number;
        };
      };
      assert.ok(body.usage, 'synthetic usage attached');
      await drainSettlements();
      const usage = await usageRow(user.id);
      assert.equal(body.usage.prompt_tokens, usage.promptTokens);
      assert.equal(body.usage.completion_tokens, usage.completionTokens);
      assert.equal(body.usage.total_tokens, usage.promptTokens + usage.completionTokens);
      assert.equal(body.usage.charge_credits, usage.creditsConsumed);
      assert.equal(res.headers.get('x-morphic-charge'), String(usage.creditsConsumed));
    });
  } finally {
    await upstream.close().catch(() => {});
  }
});

test('Phase5: chat stream with include_usage emits charge before [DONE] for model/pool/cached/unlimited', async () => {
  const upstream = await startMockUpstream(phase5CachedSse);
  const provider = await mkProvider(upstream.baseUrl);
  const cachedModel = await mkModel(provider.id, {
    cachedPrice: 500_000,
    cost: 200_000,
    providerCostCached: 100_000,
  });
  const pool = await mkModelPool({
    inputCreditsPer1m: 1_000_000,
    outputCreditsPer1m: 1_000_000,
    cachedInputCreditsPer1m: 500_000,
  });
  const poolProvider = await mkProvider(upstream.baseUrl);
  const member = await mkModel(poolProvider.id, {
    poolId: pool.id,
    cost: 200_000,
    providerCostCached: 100_000,
  });
  await mkPool(member.id, poolProvider.id, { providerModelId: 'up/p5-chat-stream', priority: 1 });
  const unlimitedProvider = await mkProvider(upstream.baseUrl);
  const unlimitedModel = await mkModel(unlimitedProvider.id, { cachedPrice: 500_000 });

  try {
    await withUpstream(upstream, async () => {
      const cases: Array<{
        label: string;
        requestedModel: string;
        expected: number;
        unlimited?: boolean;
        poolId?: string;
      }> = [
        { label: 'model cached', requestedModel: cachedModel.publicModelId, expected: 110 },
        { label: 'pool cached', requestedModel: pool.slug, expected: 110, poolId: pool.id },
        { label: 'unlimited pass', requestedModel: unlimitedModel.publicModelId, expected: 0, unlimited: true },
      ];
      for (const item of cases) {
        const { user, rawKey } = await mkUser(item.unlimited ? 0 : 1_000_000);
        if (item.unlimited) {
          await grantEntitlement({
            userId: user.id,
            allowance: 1_000_000,
            modelId: unlimitedModel.id,
            durationHours: 24,
            source: 'admin',
            unlimited: true,
          });
        }
        const res = await chat(rawKey, {
          model: item.requestedModel,
          messages: userMsg,
          stream: true,
          stream_options: { include_usage: true },
        });
        assert.equal(res.status, 200, item.label);
        assert.equal(res.headers.get('x-morphic-charge'), null, `${item.label}: stream has no charge header`);
        const text = await res.text();
        const payloads = phase5SsePayloads(text);
        const usagePayload = [...payloads]
          .reverse()
          .find((payload) => typeof payload.usage === 'object' && payload.usage !== null) as
          | { usage?: { charge_credits?: number } }
          | undefined;
        assert.ok(usagePayload, `${item.label}: final usage chunk present`);
        assert.equal(usagePayload!.usage?.charge_credits, item.expected, item.label);
        assert.ok(
          text.indexOf('"charge_credits"') < text.lastIndexOf('data: [DONE]'),
          `${item.label}: charge emitted before [DONE]`,
        );
        await drainSettlements();
        const usage = await usageRow(user.id);
        assert.equal(usage.creditsConsumed, usagePayload!.usage?.charge_credits, `${item.label}: reported equals stored`);
        if (item.poolId) assert.equal(usage.poolId, item.poolId);
      }
    });
  } finally {
    await upstream.close().catch(() => {});
  }
});

test('Phase5: chat stream without include_usage keeps no usage chunk or charge field', async () => {
  const upstream = await startMockUpstream(phase5CachedSse);
  const provider = await mkProvider(upstream.baseUrl);
  const model = await mkModel(provider.id, {
    cachedPrice: 500_000,
    cost: 200_000,
    providerCostCached: 100_000,
  });
  try {
    await withUpstream(upstream, async () => {
      const { user, rawKey } = await mkUser(1_000_000);
      const res = await chat(rawKey, {
        model: model.publicModelId,
        messages: userMsg,
        stream: true,
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-morphic-charge'), null);
      const text = await res.text();
      assert.doesNotMatch(text, /charge_credits/);
      assert.doesNotMatch(text, /"usage"/);
      assert.match(text, /data: \[DONE\]/);
      await drainSettlements();
      const usage = await usageRow(user.id);
      assert.equal(usage.creditsConsumed, 110);
    });
  } finally {
    await upstream.close().catch(() => {});
  }
});

test('Phase5: chat stream broken after usage arrives does not emit the held usage chunk', async () => {
  const previousRefund = process.env.PARTIAL_BILLING_UPSTREAM_BREAK;
  process.env.PARTIAL_BILLING_UPSTREAM_BREAK = 'refund';
  const upstream = await startMockUpstream(async (_req, res) => {
    openSse(res);
    writeSse(res, contentChunk('partial output'));
    writeSse(res, { choices: [], usage: { prompt_tokens: 100, completion_tokens: 50 } });
    await delay(20);
    if (!res.destroyed) res.destroy();
  });
  const provider = await mkProvider(upstream.baseUrl);
  const model = await mkModel(provider.id);
  try {
    await withUpstream(upstream, async () => {
      const { user, rawKey } = await mkUser(1_000_000);
      const res = await chat(rawKey, {
        model: model.publicModelId,
        messages: userMsg,
        stream: true,
        stream_options: { include_usage: true },
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-morphic-charge'), null);
      const text = await res.text();
      assert.doesNotMatch(text, /charge_credits/, 'held usage chunk not emitted on broken stream');
      assert.doesNotMatch(text, /"usage"/);
      assert.match(text, /data: \[DONE\]/);
      await drainSettlements();
      const usage = await usageRow(user.id);
      assert.equal(usage.status, 'error');
      assert.equal(usage.creditsConsumed, 0);
    });
  } finally {
    if (previousRefund === undefined) delete process.env.PARTIAL_BILLING_UPSTREAM_BREAK;
    else process.env.PARTIAL_BILLING_UPSTREAM_BREAK = previousRefund;
    await upstream.close().catch(() => {});
  }
});

test('Phase5: Responses non-stream reports usage.charge_credits and X-Morphic-Charge matching usage_records', async () => {
  const upstream = await startMockUpstream(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(cachedCompletionBody(80)));
  });
  const provider = await mkProvider(upstream.baseUrl);
  const cachedModel = await mkModel(provider.id, {
    cachedPrice: 500_000,
    cost: 200_000,
    providerCostCached: 100_000,
  });
  const pool = await mkModelPool({
    inputCreditsPer1m: 1_000_000,
    outputCreditsPer1m: 1_000_000,
    cachedInputCreditsPer1m: 500_000,
  });
  const poolProvider = await mkProvider(upstream.baseUrl);
  const member = await mkModel(poolProvider.id, {
    poolId: pool.id,
    cost: 200_000,
    providerCostCached: 100_000,
  });
  await mkPool(member.id, poolProvider.id, { providerModelId: 'up/p5-responses-ns', priority: 1 });
  const unlimitedProvider = await mkProvider(upstream.baseUrl);
  const unlimitedModel = await mkModel(unlimitedProvider.id, { cachedPrice: 500_000 });

  try {
    await withUpstream(upstream, async () => {
      const cases: Array<{
        label: string;
        requestedModel: string;
        expected: number;
        unlimited?: boolean;
        poolId?: string;
      }> = [
        { label: 'model cached', requestedModel: cachedModel.publicModelId, expected: 110 },
        { label: 'pool cached', requestedModel: pool.slug, expected: 110, poolId: pool.id },
        { label: 'unlimited pass', requestedModel: unlimitedModel.publicModelId, expected: 0, unlimited: true },
      ];
      for (const item of cases) {
        const { user, rawKey } = await mkUser(item.unlimited ? 0 : 1_000_000);
        if (item.unlimited) {
          await grantEntitlement({
            userId: user.id,
            allowance: 1_000_000,
            modelId: unlimitedModel.id,
            durationHours: 24,
            source: 'admin',
            unlimited: true,
          });
        }
        const res = await responses(rawKey, { model: item.requestedModel, input: 'hi' });
        assert.equal(res.status, 200, item.label);
        const body = (await res.json()) as { usage?: { charge_credits?: number } };
        const charge = body.usage?.charge_credits;
        assert.equal(charge, item.expected, item.label);
        assert.equal(res.headers.get('x-morphic-charge'), String(charge), `${item.label}: header`);
        await drainSettlements();
        const usage = await usageRow(user.id);
        assert.equal(usage.creditsConsumed, charge, `${item.label}: reported equals stored`);
        if (item.poolId) assert.equal(usage.poolId, item.poolId);
      }
    });
  } finally {
    await upstream.close().catch(() => {});
  }
});

test('Phase5: Responses stream reports response.completed usage.charge_credits matching usage_records', async () => {
  const upstream = await startMockUpstream(phase5CachedSse);
  const provider = await mkProvider(upstream.baseUrl);
  const cachedModel = await mkModel(provider.id, {
    cachedPrice: 500_000,
    cost: 200_000,
    providerCostCached: 100_000,
  });
  const pool = await mkModelPool({
    inputCreditsPer1m: 1_000_000,
    outputCreditsPer1m: 1_000_000,
    cachedInputCreditsPer1m: 500_000,
  });
  const poolProvider = await mkProvider(upstream.baseUrl);
  const member = await mkModel(poolProvider.id, {
    poolId: pool.id,
    cost: 200_000,
    providerCostCached: 100_000,
  });
  await mkPool(member.id, poolProvider.id, { providerModelId: 'up/p5-responses-stream', priority: 1 });
  const unlimitedProvider = await mkProvider(upstream.baseUrl);
  const unlimitedModel = await mkModel(unlimitedProvider.id, { cachedPrice: 500_000 });

  try {
    await withUpstream(upstream, async () => {
      const cases: Array<{
        label: string;
        requestedModel: string;
        expected: number;
        unlimited?: boolean;
        poolId?: string;
      }> = [
        { label: 'model cached', requestedModel: cachedModel.publicModelId, expected: 110 },
        { label: 'pool cached', requestedModel: pool.slug, expected: 110, poolId: pool.id },
        { label: 'unlimited pass', requestedModel: unlimitedModel.publicModelId, expected: 0, unlimited: true },
      ];
      for (const item of cases) {
        const { user, rawKey } = await mkUser(item.unlimited ? 0 : 1_000_000);
        if (item.unlimited) {
          await grantEntitlement({
            userId: user.id,
            allowance: 1_000_000,
            modelId: unlimitedModel.id,
            durationHours: 24,
            source: 'admin',
            unlimited: true,
          });
        }
        const res = await responses(rawKey, { model: item.requestedModel, input: 'hi', stream: true });
        assert.equal(res.status, 200, item.label);
        assert.equal(res.headers.get('x-morphic-charge'), null, `${item.label}: stream has no charge header`);
        const text = await res.text();
        const payloads = phase5SsePayloads(text);
        const completed = payloads.find((payload) => payload.type === 'response.completed') as
          | { response?: { usage?: { charge_credits?: number } } }
          | undefined;
        assert.ok(completed, `${item.label}: response.completed present`);
        const charge = completed!.response?.usage?.charge_credits;
        assert.equal(charge, item.expected, item.label);
        await drainSettlements();
        const usage = await usageRow(user.id);
        assert.equal(usage.creditsConsumed, charge, `${item.label}: reported equals stored`);
        if (item.poolId) assert.equal(usage.poolId, item.poolId);
      }
    });
  } finally {
    await upstream.close().catch(() => {});
  }
});


test('Phase5 fix: client disconnect while awaiting estimateCharge finalizes partial/client_disconnected', async () => {
  const previousSpeculative = process.env.SPECULATIVE_DISPATCH;
  process.env.SPECULATIVE_DISPATCH = 'true';
  let upstreamCalls = 0;
  let markUpstreamDone!: () => void;
  const upstreamFinished = new Promise<void>((resolve) => {
    markUpstreamDone = resolve;
  });
  const upstream = await startMockUpstream(async (_req, res) => {
    upstreamCalls += 1;
    if (upstreamCalls === 1) {
      await serveMode(res, 'ok');
      return;
    }
    openSse(res);
    writeSse(res, contentChunk('speculative completed output'));
    writeSse(res, {
      choices: [],
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    });
    endSse(res);
    markUpstreamDone();
  });
  const provider = await mkProvider(upstream.baseUrl);
  const model = await mkModel(provider.id);
  const { user, rawKey } = await mkUser(1_000_000);
  let releaseBalance: () => void = () => {};
  let markBalanceLocked!: () => void;
  const balanceLocked = new Promise<void>((resolve) => {
    markBalanceLocked = resolve;
  });
  const balanceReleased = new Promise<void>((resolve) => {
    releaseBalance = resolve;
  });
  let lockTransaction: Promise<unknown> | null = null;
  const ac = new AbortController();

  try {
    await withUpstream(upstream, async () => {
      const warm = await chat(rawKey, { model: model.publicModelId, messages: userMsg, max_tokens: 5 });
      assert.equal(warm.status, 200);
      await warm.text();
      await drainSettlements();

      lockTransaction = db.transaction(async (tx) => {
        await tx.select({ userId: s.balances.userId }).from(s.balances).where(eq(s.balances.userId, user.id)).for('update');
        markBalanceLocked();
        await balanceReleased;
      });
      await balanceLocked;

      const pendingResponse = chat(
        rawKey,
        {
          model: model.publicModelId,
          messages: userMsg,
          max_tokens: 100,
          stream: true,
          stream_options: { include_usage: true },
        },
        ac.signal,
      );
      const response = await pendingResponse;
      assert.equal(response.status, 200);
      const requestId = response.headers.get('x-request-id');
      assert.ok(requestId);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      const first = await reader.read();
      assert.equal(first.done, false);
      assert.match(decoder.decode(first.value), /speculative completed output/);

      await upstreamFinished;
      // Give the handler time to finish the upstream read loop/status and block in estimateCharge on reservationP.
      await delay(100);
      ac.abort();
      await reader.cancel().catch(() => {});
      releaseBalance();
      await lockTransaction;
      await drainSettlements();

      const logs = await requestLogsFor(user.id, 2);
      const log = logs.find((row) => row.requestId === requestId);
      assert.ok(log, 'speculative request log written');
      assert.equal(log!.status, 'partial');
      assert.equal(log!.errorType, 'client_disconnected');
      const usageRows = await db.select().from(s.usageRecords).where(eq(s.usageRecords.userId, user.id));
      const usage = usageRows.find((row) => row.requestId === requestId);
      assert.ok(usage, 'speculative usage row written');
      assert.equal(usage!.status, 'partial');
    });
  } finally {
    if (lockTransaction) {
      releaseBalance();
      await lockTransaction;
    }
    if (previousSpeculative === undefined) delete process.env.SPECULATIVE_DISPATCH;
    else process.env.SPECULATIVE_DISPATCH = previousSpeculative;
    await upstream.close().catch(() => {});
  }
});
