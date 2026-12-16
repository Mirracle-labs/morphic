/**
 * Protocol Phase 3: the Anthropic edge on the pooled route plan.
 *
 * Real DB via `app.request`; failover upstreams are real HTTP servers. The
 * client-abort case uses a real @hono/node-server gateway and a raw node:http
 * client that destroys its socket, because a mocked signal cannot prove that
 * Hono's abort plumbing runs the settle/log path.
 *
 * ANTHROPIC_ENABLED must be set before importing the app so the route mounts.
 */
import { after, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { db, schema as s } from '@morphic/db';
import { grantCredits, grantEntitlement, reserve } from '@morphic/db/billing';
import { eq, inArray } from 'drizzle-orm';
import {
  contentChunk,
  endSse,
  okCompletionBody,
  openSse,
  serveMode,
  startMockUpstream,
  streamChunks,
  writeSse,
  type MockUpstream,
  type MockUpstreamMode,
} from '../test-helpers/mock-upstream';
import type { CircuitStore } from '../domain/circuit-breaker';
import {
  buildPoolStickyKey,
  createMemoryPoolStateStore,
  readStickyModel,
  setPoolStateStoreForTests,
  writeStickyModel,
} from '../domain/pool-state';

process.env.ANTHROPIC_ENABLED = 'true';
process.env.TEST_UPSTREAM_KEY = 'sk-test';
// One failure opens a circuit in this file; the abort test asserts it stays closed.
process.env.CB_FAILURE_THRESHOLD = '1';
process.env.CB_FAILURE_WINDOW_MS = '60000';
process.env.CB_OPEN_DURATION_MS = '60000';

const { app } = await import('../app');
const { invalidateRouterCache } = await import('../domain/router');
const { drainSettlements } = await import('../domain/completion');
const { checkCircuit, setCircuitStoreForTests } = await import('../domain/circuit-breaker');

const gateway = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });

async function gatewayPort(): Promise<number> {
  for (let i = 0; i < 200; i += 1) {
    const address = gateway.address();
    if (address && typeof address === 'object') return (address as AddressInfo).port;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('gateway did not start listening');
}

const uid = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const failureKey = (providerId: string, providerModelId: string) =>
  `cb:${providerId}:${providerModelId}`;
const userMsg = [{ role: 'user', content: 'hi' }];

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
  const [user] = await db
    .insert(s.users)
    .values({ name: 'p3anth', email: `p3anth-${tag}@p3anth.test` })
    .returning();
  if (credits) {
    await grantCredits({
      userId: user!.id,
      amount: credits,
      entryType: 'admin_adjustment',
      reference: 'test',
    });
  }
  const rawKey = `mp-${randomUUID().replaceAll('-', '')}`;
  const [apiKey] = await db
    .insert(s.apiKeys)
    .values({
      userId: user!.id,
      name: 'p3anth',
      keyHash: createHash('sha256').update(rawKey).digest('hex'),
      keyPrefix: rawKey.slice(0, 10),
    })
    .returning();
  return { user: user!, rawKey, apiKeyId: apiKey!.id };
}

async function mkProvider(baseUrl: string) {
  const [provider] = await db
    .insert(s.providers)
    .values({
      name: `p3anth-${uid()}`,
      baseUrl,
      credentialReference: 'env:TEST_UPSTREAM_KEY',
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
    poolId?: string | null;
    contextLength?: number;
    providerCost?: number | null;
    cachedPrice?: number | null;
    providerCostCached?: number | null;
  } = {},
) {
  const tag = uid();
  const [model] = await db
    .insert(s.models)
    .values({
      providerId,
      fallbackProviderId: opts.fallbackProviderId ?? null,
      publicModelId: `p3anth-model-${tag}`,
      providerModelId: opts.providerModelId ?? `upstream/p3anth-${tag}`,
      displayName: 'P3ANTH',
      contextLength: opts.contextLength ?? 8192,
      inputCreditsPer1m: 1_000_000,
      outputCreditsPer1m: 1_000_000,
      cachedInputCreditsPer1m: opts.cachedPrice ?? null,
      providerCostInputPer1m: opts.providerCost ?? null,
      providerCostOutputPer1m: opts.providerCost ?? null,
      providerCostCachedInputPer1m: opts.providerCostCached ?? null,
      status: opts.status ?? 'active',
      replacementModelAlias: opts.replacementModelAlias ?? null,
      poolId: opts.poolId ?? null,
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
} = {}) {
  const tag = uid();
  const [pool] = await db
    .insert(s.modelPools)
    .values({
      slug: `p3-${tag}`.slice(0, 32),
      displayName: 'P3 Anthropic pool',
      inputCreditsPer1m: opts.inputCreditsPer1m ?? 1_000_000,
      outputCreditsPer1m: opts.outputCreditsPer1m ?? 1_000_000,
      cachedInputCreditsPer1m: opts.cachedInputCreditsPer1m ?? null,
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
  delete process.env.POOL_ENABLED;
  delete process.env.MAX_POOL_ATTEMPTS;
  delete process.env.PARTIAL_BILLING_UPSTREAM_BREAK;
  delete process.env.ANTHROPIC_DEFAULT_MODEL;
  invalidateRouterCache();
});

after(async () => {
  // A settlement still writing would deadlock with the deletes below, which null out the rows it holds.
  await drainSettlements();
  await new Promise<void>((resolve) => gateway.close(() => resolve()));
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

async function withUpstream<T>(upstream: MockUpstream, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } finally {
    await upstream.close().catch(() => {});
  }
}

const messages = (key: string, body: unknown) =>
  app.request('/v1/messages', {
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
  throw new Error('usage row was not written (did the code after the abort run?)');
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

test('402 distinguishes empty and held credit budgets on Anthropic Messages', async () => {
  const provider = await mkProvider('http://credit-refusal.upstream.test');
  const model = await mkModel(provider.id);
  process.env.ANTHROPIC_DEFAULT_MODEL = model.publicModelId;
  const empty = await mkUser(0);
  const body = { model: 'claude-sonnet-4-5', max_tokens: 50, messages: userMsg };

  const emptyResponse = await messages(empty.rawKey, body);
  assert.equal(emptyResponse.status, 402);
  assert.equal(emptyResponse.headers.get('retry-after'), null);
  const emptyJson = (await emptyResponse.json()) as { error: { type: string; message: string } };
  assert.equal(emptyJson.error.type, 'invalid_request_error');
  assert.equal(emptyJson.error.message, 'Not enough credits: this request needs 51 credits and 0 are available.');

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

  const heldResponse = await messages(held.rawKey, body);
  assert.equal(heldResponse.status, 402);
  assert.equal(heldResponse.headers.get('retry-after'), '5');
  const heldJson = (await heldResponse.json()) as { error: { type: string; message: string } };
  assert.equal(heldJson.error.type, 'invalid_request_error');
  assert.equal(
    heldJson.error.message,
    'Your other requests are holding credits: this one needs 51 and 25 are free. Retry when they finish. You can also lower the output token limit.',
  );

  const emptyLogs = await requestLogsFor(empty.user.id, 1);
  assert.equal(emptyLogs[0]!.errorType, 'insufficient_credits');
  const heldLogs = await requestLogsFor(held.user.id, 1);
  assert.equal(heldLogs[0]!.errorType, 'in_flight_budget_exhausted');
});

test('speculative Anthropic stream: a held-budget refusal uses invalid_request_error', async () => {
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
  const provider = await mkProvider(upstream.baseUrl);
  const model = await mkModel(provider.id);
  process.env.ANTHROPIC_DEFAULT_MODEL = model.publicModelId;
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
    const warm = await messages(rawKey, {
      model: 'claude-sonnet-4-5',
      max_tokens: 5,
      messages: userMsg,
    });
    assert.equal(warm.status, 200);
    await warm.text();
    await drainSettlements();
    await reserve({
      userId: user.id,
      apiKeyId,
      model: { id: model.id, contextLength: model.contextLength, pricing },
      promptTokens: 0,
      requestedMaxTokens: 250,
      requestId: `held-anthropic-stream-${uid()}`,
    });

    lockTransaction = db.transaction(async (tx) => {
      await tx.select({ userId: s.balances.userId }).from(s.balances).where(eq(s.balances.userId, user.id)).for('update');
      markBalanceLocked();
      await balanceReleased;
    });
    await balanceLocked;
    const pendingResponse = messages(rawKey, {
      model: 'claude-sonnet-4-5',
      max_tokens: 100,
      messages: userMsg,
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
    assert.match(text, /event: error/);
    assert.match(text, /"type":"invalid_request_error"/);
    assert.match(text, /Your other requests are holding credits: this one needs 101 and 45 are free/);
    assert.doesNotMatch(text, /"type":"api_error"|upstream provider error/);
    const logs = await requestLogsFor(user.id, 2);
    assert.ok(logs.some((log) => log.errorType === 'in_flight_budget_exhausted'));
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

// ── Tests ───────────────────────────────────────────────────────────────────

test('Phase3: primary 500 fails over to the fallback and settles at the served route price', async () => {
  process.env.POOL_ENABLED = 'true';
  const hits: string[] = [];
  const upstream = await startRoutedUpstream({ p: '500', f: 'ok' }, hits);
  const primary = await mkProvider(`${upstream.baseUrl}/p`);
  const fallback = await mkProvider(`${upstream.baseUrl}/f`);
  const model = await mkModel(primary.id);
  await mkPool(model.id, primary.id, {
    providerModelId: `pool/primary-${uid()}`,
    priority: 1,
    costInputPer1m: 1_000_000,
    costOutputPer1m: 1_000_000,
  });
  const fallbackPool = await mkPool(model.id, fallback.id, {
    providerModelId: `pool/fallback-${uid()}`,
    priority: 2,
    costInputPer1m: 2_000_000,
    costOutputPer1m: 2_000_000,
  });
  process.env.ANTHROPIC_DEFAULT_MODEL = model.publicModelId;
  const { user, rawKey } = await mkUser();

  try {
    await withUpstream(upstream, async () => {
      const res = await messages(rawKey, {
        model: 'claude-sonnet-4-5',
        max_tokens: 20,
        messages: userMsg,
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        type: string;
        content: Array<{ type: string; text?: string }>;
      };
      assert.equal(body.type, 'message');
      assert.deepEqual(body.content, [{ type: 'text', text: 'ok' }]);
    });
  } finally {
    await upstream.close().catch(() => {});
  }

  assert.deepEqual(hits, ['p', 'f'], 'the fallback is used only after the primary fails');
  const log = await requestLogFor(user.id);
  assert.equal(log.attempts, 2);
  assert.equal(log.servedProviderId, fallback.id);
  assert.equal(log.servedProviderModelId, fallbackPool.providerModelId);
  assert.deepEqual(log.failoverReasons, ['http_500']);

  const usage = await usageRow(user.id);
  assert.equal(usage.status, 'success');
  // User-facing price is model-level: 3 prompt + 2 completion tokens = 5 credits.
  assert.equal(usage.creditsConsumed, 5);
  // Upstream cost must use the served fallback pool entry's override (2x model-level).
  assert.equal(usage.upstreamCostCredits, 10);
  assert.equal(usage.providerId, fallback.id, 'settle records the served provider id');
  assert.equal(usage.poolId, null, 'a model-id request has no pool id');
});

test('Phase3: all candidates exhausted returns the terminal Anthropic envelope (500 api_error)', async () => {
  process.env.POOL_ENABLED = 'true';
  const hits: string[] = [];
  const upstream = await startRoutedUpstream({ p1: '500', p2: '500' }, hits);
  const p1 = await mkProvider(`${upstream.baseUrl}/p1`);
  const p2 = await mkProvider(`${upstream.baseUrl}/p2`);
  const model = await mkModel(p1.id);
  await mkPool(model.id, p1.id, { providerModelId: `pool/a-${uid()}`, priority: 1 });
  await mkPool(model.id, p2.id, { providerModelId: `pool/b-${uid()}`, priority: 2 });
  process.env.ANTHROPIC_DEFAULT_MODEL = model.publicModelId;
  const { user, rawKey } = await mkUser();

  try {
    await withUpstream(upstream, async () => {
      const res = await messages(rawKey, {
        model: 'claude-sonnet-4-5',
        max_tokens: 20,
        messages: userMsg,
      });
      // Every candidate failing keeps the upstream error mapping (500 api_error or 529);
      // 503 is only for the case where no candidate can be tried at all.
      assert.equal(res.status, 500);
      const text = await res.text();
      const body = JSON.parse(text) as { type: string; error: { type: string; message: string } };
      assert.equal(body.type, 'error');
      assert.equal(body.error.type, 'api_error');
      assert.equal(text.includes('mock upstream'), false, 'no upstream text leaks');
    });
  } finally {
    await upstream.close().catch(() => {});
  }

  assert.deepEqual(hits, ['p1', 'p2'], 'every candidate is attempted up to MAX_POOL_ATTEMPTS');
  const log = await requestLogFor(user.id);
  assert.equal(log.attempts, 2);
  assert.equal(log.status, 'error');
  const usage = await usageRow(user.id);
  assert.equal(usage.status, 'error');
  assert.equal(usage.creditsConsumed, 0, 'all-candidates-fail is fully refunded');
});

test('Phase3: all circuits open is 503 provider_unavailable with a clamped Retry-After', async () => {
  const hits: string[] = [];
  const upstream = await startRoutedUpstream({ p: 'ok' }, hits);
  const store = createSpyStore();
  setCircuitStoreForTests(store);

  const provider = await mkProvider(`${upstream.baseUrl}/p`);
  const model = await mkModel(provider.id);
  process.env.ANTHROPIC_DEFAULT_MODEL = model.publicModelId;
  await store.set(
    failureKey(provider.id, model.providerModelId),
    { state: 'open', openUntil: new Date(Date.now() + 45_000).toISOString(), failures: '5' },
    60_000,
  );
  const { user, rawKey } = await mkUser();

  await withUpstream(upstream, async () => {
    const res = await messages(rawKey, {
      model: 'claude-sonnet-4-5',
      max_tokens: 20,
      messages: userMsg,
    });
    assert.equal(res.status, 503);
    const body = (await res.json()) as {
      type: string;
      error: { type: string; message: string };
    };
    assert.equal(body.type, 'error');
    assert.equal(body.error.type, 'api_error');
    assert.equal(body.error.message, 'The model is temporarily unavailable. Please retry.');
    const retryAfter = Number(res.headers.get('retry-after'));
    assert.ok(Number.isInteger(retryAfter), 'Retry-After is an integer number of seconds');
    assert.ok(retryAfter >= 1 && retryAfter <= 120, `Retry-After ${retryAfter} is clamped`);
  });

  assert.deepEqual(hits, [], 'no upstream call for an open circuit');
  assert.equal((await reservationsFor(user.id)).length, 0, 'nothing was reserved');
});

test('Phase3: a client abort mid-stream bills partial and never fails the provider', async () => {
  const hits: string[] = [];
  const store = createSpyStore();
  setCircuitStoreForTests(store);
  const upstream = await startMockUpstream(async (_req, res) => {
    hits.push('p');
    openSse(res);
    await streamChunks(
      res,
      [contentChunk('hello-1'), contentChunk(' hello-2'), contentChunk(' hello-3')],
      { intervalMs: 100 },
    );
  });

  const provider = await mkProvider(upstream.baseUrl);
  const model = await mkModel(provider.id);
  process.env.ANTHROPIC_DEFAULT_MODEL = model.publicModelId;
  const { user, rawKey } = await mkUser();
  const port = await gatewayPort();

  try {
    await withUpstream(upstream, () =>
      streamAndMaybeAbort({
        port,
        key: rawKey,
        body: {
          model: 'claude-sonnet-4-5',
          max_tokens: 50,
          stream: true,
          messages: userMsg,
        },
        destroyWhen: (chunk) => chunk.includes('hello-1'),
      }),
    );

    const usage = await usageRow(user.id);
    assert.equal(usage.status, 'partial');
    assert.ok(usage.creditsConsumed > 0, 'delivered tokens are chargeable');
    assert.ok(usage.completionTokens > 0);

    assert.deepEqual(hits, ['p']);
    assert.deepEqual(store.incrCalls, [], 'a client disconnect is not a provider failure');
    assert.equal((await checkCircuit(provider.id, model.providerModelId)).open, false);

    const log = await requestLogFor(user.id);
    assert.equal(log.status, 'partial');
    assert.equal(log.errorType, 'client_disconnected');
  } finally {
    await upstream.close().catch(() => {});
  }
});

test('Phase3: an upstream cut mid-stream is partial by default and error when refunding', async () => {
  const hits: string[] = [];
  const upstream = await startRoutedUpstream({ p: 'cut-mid-stream', f: 'sse-ok' }, hits);
  const primary = await mkProvider(`${upstream.baseUrl}/p`);
  const fallback = await mkProvider(`${upstream.baseUrl}/f`);
  const model = await mkModel(primary.id, { fallbackProviderId: fallback.id });
  process.env.ANTHROPIC_DEFAULT_MODEL = model.publicModelId;

  try {
    const first = await mkUser();
    const firstRes = await messages(first.rawKey, {
      model: 'claude-sonnet-4-5',
      max_tokens: 50,
      stream: true,
      messages: userMsg,
    });
    assert.equal(firstRes.status, 200);
    const firstText = await firstRes.text();
    assert.ok(firstText.includes('ok'), 'the delivered chunk reached the client');
    assert.match(firstText, /upstream provider error/);
    assert.doesNotMatch(firstText, /provider_timeout/);
    assert.equal(firstText.includes('message_stop'), false, 'a broken stream does not complete');

    const partial = await usageRow(first.user.id);
    assert.equal(partial.status, 'partial');
    assert.ok(partial.creditsConsumed > 0);
    assert.equal(partial.providerId, primary.id, 'partial settlement records the served provider');

    // Refund mode: the same break is not chargeable.
    process.env.PARTIAL_BILLING_UPSTREAM_BREAK = 'refund';
    const second = await mkUser();
    const secondRes = await messages(second.rawKey, {
      model: 'claude-sonnet-4-5',
      max_tokens: 50,
      stream: true,
      messages: userMsg,
    });
    assert.equal(secondRes.status, 200);
    await secondRes.text();

    const refunded = await usageRow(second.user.id);
    assert.equal(refunded.status, 'error');
    assert.equal(refunded.creditsConsumed, 0, 'refund mode fully refunds an upstream break');
  } finally {
    await upstream.close().catch(() => {});
  }

  assert.deepEqual(hits, ['p', 'p'], 'headers were sent, so the fallback must never be tried');
});

test('Phase3: a deprecated alias redirect still fails over and sets X-Morphic-Warning', async () => {
  const hits: string[] = [];
  const upstream = await startRoutedUpstream({ p: '500', f: 'ok' }, hits);

  const deprecatedProvider = await mkProvider(`${upstream.baseUrl}/p`);
  const replacementPrimary = await mkProvider(`${upstream.baseUrl}/p`);
  const replacementFallback = await mkProvider(`${upstream.baseUrl}/f`);

  const replacement = await mkModel(replacementPrimary.id, {
    fallbackProviderId: replacementFallback.id,
  });
  const deprecated = await mkModel(deprecatedProvider.id, {
    status: 'deprecated',
    replacementModelAlias: replacement.publicModelId,
  });
  process.env.ANTHROPIC_DEFAULT_MODEL = deprecated.publicModelId;
  const { rawKey } = await mkUser();

  try {
    await withUpstream(upstream, async () => {
      const res = await messages(rawKey, {
        model: 'claude-sonnet-4-5',
        max_tokens: 20,
        messages: userMsg,
      });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('x-morphic-warning') ?? '', /redirected to/);
      const body = (await res.json()) as { type: string; content: Array<{ text?: string }> };
      assert.equal(body.type, 'message');
      assert.equal(body.content[0]?.text, 'ok');
    });
  } finally {
    await upstream.close().catch(() => {});
  }

  assert.deepEqual(hits, ['p', 'f'], 'the redirected model uses its own candidates');
});

test('Phase3: a non-stream unusable body fails over to a valid fallback', async () => {
  const hits: string[] = [];
  const upstream = await startMockUpstream(async (req, res) => {
    const prefix = new URL(req.url ?? '/', 'http://mock').pathname.split('/')[1] ?? 'p';
    hits.push(prefix);
    if (prefix === 'p') {
      // A 2xx OpenAI-shaped object with no `choices` cannot become an Anthropic
      // message, so the Anthropic edge must classify it as `invalid_body`.
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(okCompletionBody('fallback-ok')));
  });

  const primary = await mkProvider(`${upstream.baseUrl}/p`);
  const fallback = await mkProvider(`${upstream.baseUrl}/f`);
  const model = await mkModel(primary.id, { fallbackProviderId: fallback.id });
  process.env.ANTHROPIC_DEFAULT_MODEL = model.publicModelId;
  const { user, rawKey } = await mkUser();

  try {
    await withUpstream(upstream, async () => {
      const res = await messages(rawKey, {
        model: 'claude-sonnet-4-5',
        max_tokens: 20,
        messages: userMsg,
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { content: Array<{ text?: string }> };
      assert.equal(body.content[0]?.text, 'fallback-ok');
    });
  } finally {
    await upstream.close().catch(() => {});
  }

  assert.deepEqual(hits, ['p', 'f']);
  const log = await requestLogFor(user.id);
  assert.equal(log.attempts, 2);
  assert.deepEqual(log.failoverReasons, ['invalid_body']);
  assert.equal((await usageRow(user.id)).status, 'success');
});

test('Phase3: post-200 invalid body error row uses cached usage for upstream cost and stores cached_tokens', async () => {
  const upstream = await startMockUpstream(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        usage: {
          prompt_tokens: 100,
          completion_tokens: 50,
          prompt_tokens_details: { cached_tokens: 80 },
        },
      }),
    );
  });
  const provider = await mkProvider(upstream.baseUrl);
  const model = await mkModel(provider.id, {
    providerCost: 200_000,
    providerCostCached: 100_000,
  });
  process.env.ANTHROPIC_DEFAULT_MODEL = model.publicModelId;
  const { user, rawKey } = await mkUser();

  await withUpstream(upstream, async () => {
    const res = await messages(rawKey, {
      model: 'claude-sonnet-4-5',
      max_tokens: 500,
      messages: userMsg,
    });
    assert.notEqual(res.status, 200);
    await res.text();
  });

  await drainSettlements();
  const usage = await usageRow(user.id);
  assert.equal(usage.status, 'error');
  assert.equal(usage.promptTokens, 100);
  assert.equal(usage.cachedTokens, 80);
  assert.equal(usage.completionTokens, 50);
  assert.equal(usage.creditsConsumed, 0);
  assert.equal(usage.upstreamCostCredits, 22);
});

// ── Real-socket client abort helper ─────────────────────────────────────────

interface ClientRequestOptions {
  port: number;
  key: string;
  body: unknown;
  /** Called for every response chunk; return true to destroy the socket. */
  destroyWhen?: (chunk: string, response: IncomingMessage) => boolean;
}

/** Open a streaming request with a raw socket and destroy it mid-stream. */
function streamAndMaybeAbort({
  port,
  key,
  body,
  destroyWhen,
}: ClientRequestOptions): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path: '/v1/messages',
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`unexpected gateway status ${res.statusCode}`));
          return;
        }
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          resolve();
        };
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          if (destroyWhen?.(chunk, res)) {
            res.destroy();
            finish();
          }
        });
        res.on('end', finish);
        res.on('close', finish);
        res.on('error', (error: NodeJS.ErrnoException) => {
          if (error.code === 'ECONNRESET') finish();
          else reject(error);
        });
      },
    );
    req.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNRESET' || error.code === 'EPIPE') resolve();
      else reject(error);
    });
    req.end(JSON.stringify(body));
  });
}

test('Phase3: idle upstream stream returns api_error and logs only safe break metadata', async () => {
  const previousIdleTimeout = process.env.UPSTREAM_STREAM_IDLE_TIMEOUT_MS;
  const previousDefaultModel = process.env.ANTHROPIC_DEFAULT_MODEL;
  process.env.UPSTREAM_STREAM_IDLE_TIMEOUT_MS = '200';
  const prompt = 'private Anthropic prompt';
  const upstreamText = 'private Anthropic upstream';
  const upstream = await startMockUpstream(async (_req, res) => {
    openSse(res);
    writeSse(res, contentChunk(upstreamText));
    await new Promise<void>((resolve) => res.once('close', resolve));
  });
  const provider = await mkProvider(upstream.baseUrl);
  const model = await mkModel(provider.id);
  process.env.ANTHROPIC_DEFAULT_MODEL = model.publicModelId;
  const { user, rawKey } = await mkUser();
  const warnings: unknown[][] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args);

  try {
    await withUpstream(upstream, async () => {
      const response = await messages(rawKey, {
        model: 'claude-sonnet-4-5',
        max_tokens: 50,
        stream: true,
        messages: [{ role: 'user', content: prompt }],
      });
      assert.equal(response.status, 200);
      const text = await response.text();
      assert.match(text, /The model sent no data for 0\.2 seconds, so the response was cut\. Retry, or ask for a smaller output\./);
      assert.match(text, /api_error/);

      await drainSettlements();
      const log = await requestLogFor(user.id);
      assert.equal(log.status, 'partial');
      assert.equal(log.errorType, 'stream_idle_timeout');

      const requestId = response.headers.get('x-request-id');
      const streamWarnings = warnings.filter((args) => args[0] === '[gateway] upstream stream broke');
      assert.equal(streamWarnings.length, 1);
      assert.deepEqual(streamWarnings[0]?.[1], {
        requestId,
        model: model.publicModelId,
        provider: provider.name,
        reason: 'idle_timeout',
        idleMs: 200,
        outputTokens: Math.ceil(upstreamText.length / 4),
      });
      const serialized = JSON.stringify(streamWarnings[0]?.[1]);
      for (const sensitive of [rawKey, prompt, upstreamText, 'sk-test']) {
        assert.equal(serialized.includes(sensitive), false, `${sensitive} must not appear in the warning`);
      }
    });
  } finally {
    console.warn = originalWarn;
    if (previousIdleTimeout === undefined) delete process.env.UPSTREAM_STREAM_IDLE_TIMEOUT_MS;
    else process.env.UPSTREAM_STREAM_IDLE_TIMEOUT_MS = previousIdleTimeout;
    if (previousDefaultModel === undefined) delete process.env.ANTHROPIC_DEFAULT_MODEL;
    else process.env.ANTHROPIC_DEFAULT_MODEL = previousDefaultModel;
  }
});

test('vision: /v1/messages answers for a model that cannot read the image, with a notice', async () => {
  const previousDefaultModel = process.env.ANTHROPIC_DEFAULT_MODEL;
  const seen: string[] = [];
  const upstream = await startMockUpstream(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const sent = Buffer.concat(chunks).toString();
    seen.push(sent);
    await serveMode(res, JSON.parse(sent).stream ? 'sse-ok' : 'ok', { content: 'the answer' });
  });
  const model = await mkModel((await mkProvider(upstream.baseUrl)).id);
  process.env.ANTHROPIC_DEFAULT_MODEL = model.publicModelId;
  const { rawKey } = await mkUser();
  const body = {
    model: 'claude-sonnet-4-5',
    max_tokens: 50,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'look' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
        ],
      },
    ],
  };

  try {
    await withUpstream(upstream, async () => {
      const plain = await messages(rawKey, body);
      assert.equal(plain.status, 200);
      const content = ((await plain.json()) as { content: { type: string; text?: string }[] }).content;
      // One block, so a client that joins text blocks does not glue the notice to the answer.
      assert.equal(content.length, 1);
      assert.match(content[0]!.text ?? '', /based on your text only\.\n\nthe answer$/);

      const streamed = await messages(rawKey, { ...body, stream: true });
      assert.equal(streamed.status, 200);
      const text = await streamed.text();
      assert.ok(text.includes('This model cannot see images'));
      assert.ok(seen.every((sent) => !sent.includes('image_url') && sent.includes('that you cannot see')));
    });
  } finally {
    if (previousDefaultModel === undefined) delete process.env.ANTHROPIC_DEFAULT_MODEL;
    else process.env.ANTHROPIC_DEFAULT_MODEL = previousDefaultModel;
  }
});

// ── Phase 2: pool alias routing through /v1/messages ────────────────────────

test('Phase2: Anthropic pool request uses pool price, sets served header and keeps requested model', async () => {
  const upstream = await startMockUpstream(async (req, res) => {
    for await (const chunk of req) void chunk;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(okCompletionBody('anthropic-pool-ok')));
  });
  const provider = await mkProvider(upstream.baseUrl);
  const pool = await mkModelPool();
  const member = await mkModel(provider.id, { poolId: pool.id, providerCost: 200_000 });
  await mkPool(member.id, provider.id, { providerModelId: 'up/p3-pool', priority: 1 });
  const { user, rawKey } = await mkUser();

  const res = await withUpstream(upstream, async () =>
    messages(rawKey, { model: pool.slug, max_tokens: 50, messages: userMsg }),
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-morphic-served-model'), member.publicModelId);
  const body = (await res.json()) as { model: string; content: Array<{ text?: string }> };
  assert.equal(body.model, pool.slug, 'Anthropic response model is what the client sent');
  assert.equal(body.content[0]?.text, 'anthropic-pool-ok');

  await drainSettlements();
  const [usage] = await db.select().from(s.usageRecords).where(eq(s.usageRecords.userId, user.id));
  assert.equal(usage!.creditsConsumed, 5);
  assert.equal(usage!.upstreamCostCredits, 2);
  assert.equal(usage!.modelId, member.id);
  assert.equal(usage!.providerId, provider.id);
  assert.equal(usage!.poolId, pool.id);
});

test('Phase2: Anthropic pool prompt too long returns 400 invalid_request_error without calling upstream', async () => {
  let hits = 0;
  const upstream = await startMockUpstream(async (_req, res) => {
    hits += 1;
    await serveMode(res, 'ok');
  });
  const provider = await mkProvider(upstream.baseUrl);
  const pool = await mkModelPool();
  const member = await mkModel(provider.id, { poolId: pool.id, providerCost: 200_000, contextLength: 1024 });
  await mkPool(member.id, provider.id, { providerModelId: 'up/p3-long', priority: 1 });
  const { rawKey } = await mkUser();

  try {
    const res = await messages(rawKey, {
      model: pool.slug,
      max_tokens: 20,
      messages: [{ role: 'user', content: 'a'.repeat(6000) }],
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { type: string; error: { type: string; message: string } };
    assert.equal(body.type, 'error');
    assert.equal(body.error.type, 'invalid_request_error');
    assert.match(body.error.message, /too long/i);
    assert.equal(hits, 0);
  } finally {
    await upstream.close().catch(() => {});
  }
});

test('Phase2: Anthropic broken-stream completion estimate counts reasoning text', async () => {
  const upstream = await startMockUpstream(async (_req, res) => {
    openSse(res);
    writeSse(res, { choices: [{ delta: { reasoning_content: 'reasoning words that count toward completion tokens' } }] });
    await delay(20);
    if (!res.destroyed) res.destroy();
  });
  const provider = await mkProvider(upstream.baseUrl);
  const model = await mkModel(provider.id);
  process.env.ANTHROPIC_DEFAULT_MODEL = model.publicModelId;
  const { user, rawKey } = await mkUser();

  await withUpstream(upstream, async () => {
    const res = await messages(rawKey, {
      model: 'claude-sonnet-4-5',
      max_tokens: 50,
      stream: true,
      messages: userMsg,
    });
    assert.equal(res.status, 200);
    await res.text();
  });

  await drainSettlements();
  const usage = await usageRow(user.id);
  assert.ok(usage.completionTokens > 5, `reasoning text was estimated (got ${usage.completionTokens})`);
  assert.equal(usage.status, 'partial');
  assert.ok(usage.creditsConsumed > 0);
});

test('Phase2: Anthropic pool failover moves to another member and records served model, provider and pool', async () => {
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
    res.end(JSON.stringify(okCompletionBody('anth-pool-fallback')));
  });
  const providerA = await mkProvider(`${upstream.baseUrl}/a`);
  const providerB = await mkProvider(`${upstream.baseUrl}/b`);
  const pool = await mkModelPool();
  const modelA = await mkModel(providerA.id, { poolId: pool.id, providerCost: 200_000 });
  const modelB = await mkModel(providerB.id, { poolId: pool.id, providerCost: 200_000 });
  await mkPool(modelA.id, providerA.id, { providerModelId: 'up/anth-a', priority: 1 });
  await mkPool(modelB.id, providerB.id, { providerModelId: 'up/anth-b', priority: 1 });
  const { user, rawKey } = await mkUser();

  await withUpstream(upstream, async () => {
    const res = await messages(rawKey, { model: pool.slug, max_tokens: 20, messages: userMsg });
    assert.equal(res.status, 200);
    assert.equal(hits.length, 2, 'the failed member fails over to the other member');
    const firstWasA = hits[0] === 'a';
    const servedProvider = firstWasA ? providerB : providerA;
    const servedModel = firstWasA ? modelB : modelA;
    assert.equal(res.headers.get('x-morphic-served-model'), servedModel.publicModelId);
    const body = (await res.json()) as { content: Array<{ text?: string }> };
    assert.equal(body.content[0]?.text, 'anth-pool-fallback');

    await drainSettlements();
    const [usage] = await db.select().from(s.usageRecords).where(eq(s.usageRecords.userId, user.id));
    assert.equal(usage!.status, 'success');
    assert.equal(usage!.creditsConsumed, 5);
    assert.equal(usage!.upstreamCostCredits, 2);
    assert.equal(usage!.modelId, servedModel.id);
    assert.equal(usage!.providerId, servedProvider.id);
    assert.equal(usage!.poolId, pool.id);
  });
});

test('Phase2: Anthropic pool request max_tokens above HARD_RESERVE_CAP is clamped to the reserved cap', async () => {
  let forwarded: Record<string, unknown> | null = null;
  const upstream = await startMockUpstream(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    forwarded = JSON.parse(raw) as Record<string, unknown>;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(okCompletionBody('anth-cap-ok')));
  });
  const provider = await mkProvider(upstream.baseUrl);
  const pool = await mkModelPool();
  const member = await mkModel(provider.id, { poolId: pool.id, providerCost: 200_000 });
  await mkPool(member.id, provider.id, { providerModelId: 'up/anth-cap', priority: 1 });
  const { rawKey } = await mkUser();
  const previousCap = process.env.HARD_RESERVE_CAP;
  process.env.HARD_RESERVE_CAP = '100';

  try {
    await withUpstream(upstream, async () => {
      const res = await messages(rawKey, { model: pool.slug, max_tokens: 500, messages: userMsg });
      assert.equal(res.status, 200);
      await res.text();
    });
  } finally {
    if (previousCap === undefined) delete process.env.HARD_RESERVE_CAP;
    else process.env.HARD_RESERVE_CAP = previousCap;
  }

  assert.equal(forwarded!.max_tokens, 100, 'upstream cap is the reserved output cap, not the client max_tokens');
  await drainSettlements();
});

// ── Phase 3: cached input rate on Anthropic Messages ─────────────────────────

function cachedUsageCompletionBody() {
  return {
    id: 'mock-anth-cached',
    object: 'chat.completion',
    model: 'upstream/internal-model',
    choices: [{ index: 0, message: { role: 'assistant', content: 'cached ok' }, finish_reason: 'stop' }],
    usage: {
      prompt_tokens: 100,
      completion_tokens: 50,
      total_tokens: 150,
      prompt_tokens_details: { cached_tokens: 80 },
    },
  };
}

test('Phase3: Anthropic non-stream bills from OpenAI totals, reports cache_read_input_tokens and stores cached_tokens', async () => {
  const upstream = await startMockUpstream(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(cachedUsageCompletionBody()));
  });
  const provider = await mkProvider(upstream.baseUrl);
  const model = await mkModel(provider.id, {
    cachedPrice: 500_000,
    providerCost: 200_000,
    providerCostCached: 100_000,
  });
  process.env.ANTHROPIC_DEFAULT_MODEL = model.publicModelId;
  const { user, rawKey } = await mkUser();

  await withUpstream(upstream, async () => {
    const res = await messages(rawKey, { model: 'claude-sonnet-4-5', max_tokens: 500, messages: userMsg });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number };
    };
    // Wire usage is not double-subtracted: input_tokens is the uncached remainder.
    assert.deepEqual(body.usage, {
      input_tokens: 20,
      output_tokens: 50,
      cache_read_input_tokens: 80,
      charge_credits: 110,
    });
    assert.equal(res.headers.get('x-morphic-charge'), '110');
  });

  await drainSettlements();
  const usage = await usageRow(user.id);
  assert.equal(usage.promptTokens, 100);
  assert.equal(usage.cachedTokens, 80);
  assert.equal(usage.completionTokens, 50);
  assert.equal(usage.creditsConsumed, 110);
  assert.equal(usage.upstreamCostCredits, 22);
});

test('Phase3: Anthropic stream bills cached tokens and reports cache_read_input_tokens on message_delta', async () => {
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
    providerCost: 200_000,
    providerCostCached: 100_000,
  });
  process.env.ANTHROPIC_DEFAULT_MODEL = model.publicModelId;
  const { user, rawKey } = await mkUser();

  await withUpstream(upstream, async () => {
    const res = await messages(rawKey, {
      model: 'claude-sonnet-4-5',
      max_tokens: 500,
      stream: true,
      messages: userMsg,
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /"cache_read_input_tokens":80/);
    assert.match(text, /"output_tokens":50/);
  });

  await drainSettlements();
  const usage = await usageRow(user.id);
  assert.equal(usage.promptTokens, 100);
  assert.equal(usage.cachedTokens, 80);
  assert.equal(usage.completionTokens, 50);
  assert.equal(usage.creditsConsumed, 110);
  assert.equal(usage.upstreamCostCredits, 22);
});

test('Phase3: OpenAI and Anthropic bills are identical for the same upstream cached usage', async () => {
  const upstream = await startMockUpstream(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(cachedUsageCompletionBody()));
  });
  const provider = await mkProvider(upstream.baseUrl);
  const model = await mkModel(provider.id, {
    cachedPrice: 500_000,
    providerCost: 200_000,
    providerCostCached: 100_000,
  });
  process.env.ANTHROPIC_DEFAULT_MODEL = model.publicModelId;
  const openaiUser = await mkUser();
  const anthropicUser = await mkUser();

  await withUpstream(upstream, async () => {
    const openaiRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${openaiUser.rawKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: model.publicModelId, messages: userMsg }),
    });
    assert.equal(openaiRes.status, 200);
    await openaiRes.text();

    const anthropicRes = await messages(anthropicUser.rawKey, {
      model: 'claude-sonnet-4-5',
      max_tokens: 500,
      messages: userMsg,
    });
    assert.equal(anthropicRes.status, 200);
    await anthropicRes.text();
  });

  await drainSettlements();
  const openaiUsage = await usageRow(openaiUser.user.id);
  const anthropicUsage = await usageRow(anthropicUser.user.id);
  assert.equal(anthropicUsage.promptTokens, openaiUsage.promptTokens);
  assert.equal(anthropicUsage.cachedTokens, openaiUsage.cachedTokens);
  assert.equal(anthropicUsage.creditsConsumed, openaiUsage.creditsConsumed);
  assert.equal(anthropicUsage.upstreamCostCredits, openaiUsage.upstreamCostCredits);
  assert.equal(openaiUsage.creditsConsumed, 110);
  assert.equal(openaiUsage.upstreamCostCredits, 22);
});


// ── Phase 4: share cap and sticky routing on Anthropic Messages ──────────────

const anthropicRequestWithHeaders = (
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

test('Phase4: same X-Session-Id hits the same member on a second Anthropic request', async () => {
  const store = createMemoryPoolStateStore();
  setPoolStateStoreForTests(store);
  try {
    const upstream = await startMockUpstream(async (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(okCompletionBody('anth-sticky-ok')));
    });
    const providerA = await mkProvider(`${upstream.baseUrl}/a`);
    const providerB = await mkProvider(`${upstream.baseUrl}/b`);
    const pool = await mkModelPool();
    const modelA = await mkModel(providerA.id, { poolId: pool.id, providerCost: 200_000 });
    const modelB = await mkModel(providerB.id, { poolId: pool.id, providerCost: 200_000 });
    await mkPool(modelA.id, providerA.id, { providerModelId: 'up/p4-aa', priority: 1 });
    await mkPool(modelB.id, providerB.id, { providerModelId: 'up/p4-ab', priority: 1 });
    const { rawKey, apiKeyId } = await mkUser();
    const sessionId = 'p4-anth-session';
    const originalRandom = Math.random;

    try {
      await withUpstream(upstream, async () => {
        Math.random = () => 0;
        const first = await anthropicRequestWithHeaders(
          '/v1/messages',
          rawKey,
          { model: pool.slug, max_tokens: 20, messages: userMsg },
          { 'x-session-id': sessionId },
        );
        assert.equal(first.status, 200);
        const firstServed = first.headers.get('x-morphic-served-model');
        assert.ok(firstServed);
        await first.text();
        await drainSettlements();

        Math.random = () => 0.99;
        const second = await anthropicRequestWithHeaders(
          '/v1/messages',
          rawKey,
          { model: pool.slug, max_tokens: 20, messages: userMsg },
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

test('Phase4: Anthropic pool failover rewrites sticky to the served member', async () => {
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
      res.end(JSON.stringify(okCompletionBody('anth-failover-ok')));
    });
    const providerA = await mkProvider(`${upstream.baseUrl}/a`);
    const providerB = await mkProvider(`${upstream.baseUrl}/b`);
    const pool = await mkModelPool();
    const modelA = await mkModel(providerA.id, { poolId: pool.id, providerCost: 200_000 });
    const modelB = await mkModel(providerB.id, { poolId: pool.id, providerCost: 200_000 });
    await mkPool(modelA.id, providerA.id, { providerModelId: 'up/p4-afa', priority: 1 });
    await mkPool(modelB.id, providerB.id, { providerModelId: 'up/p4-afb', priority: 1 });
    const { rawKey, apiKeyId } = await mkUser();
    const sessionId = 'p4-anth-failover';
    const stickyKey = buildPoolStickyKey({ poolId: pool.id, apiKeyId, sessionId })!;
    await writeStickyModel(stickyKey, modelA.id, 60);

    await withUpstream(upstream, async () => {
      const res = await anthropicRequestWithHeaders(
        '/v1/messages',
        rawKey,
        { model: pool.slug, max_tokens: 20, messages: userMsg },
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


// ── Phase 5: reported charge equals stored credits_consumed ───────────────────

const phase5AnthropicSsePayloads = (text: string): Record<string, unknown>[] =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice('data:'.length).trim())
    .filter((payload) => payload !== '' && payload !== '[DONE]')
    .map((payload) => JSON.parse(payload) as Record<string, unknown>);

const phase5AnthropicCachedSse = async (_req: unknown, res: Parameters<Parameters<typeof startMockUpstream>[0]>[1]) => {
  openSse(res);
  writeSse(res, contentChunk('anth p5 cached stream'));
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

test('Phase5: Anthropic non-stream reports usage.charge_credits and X-Morphic-Charge matching usage_records (model, pool, cached, unlimited)', async () => {
  const upstream = await startMockUpstream(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(cachedUsageCompletionBody()));
  });
  const provider = await mkProvider(upstream.baseUrl);
  const cachedModel = await mkModel(provider.id, {
    cachedPrice: 500_000,
    providerCost: 200_000,
    providerCostCached: 100_000,
  });
  const pool = await mkModelPool({ cachedInputCreditsPer1m: 500_000 });
  const poolProvider = await mkProvider(upstream.baseUrl);
  const member = await mkModel(poolProvider.id, {
    poolId: pool.id,
    providerCost: 200_000,
    providerCostCached: 100_000,
  });
  await mkPool(member.id, poolProvider.id, { providerModelId: 'up/p5-anth-ns', priority: 1 });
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
        const res = await messages(rawKey, {
          model: item.requestedModel,
          max_tokens: 500,
          messages: userMsg,
        });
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

test('Phase5: Anthropic stream reports message_delta usage.charge_credits matching usage_records (model, pool, cached, unlimited)', async () => {
  const upstream = await startMockUpstream(phase5AnthropicCachedSse);
  const provider = await mkProvider(upstream.baseUrl);
  const cachedModel = await mkModel(provider.id, {
    cachedPrice: 500_000,
    providerCost: 200_000,
    providerCostCached: 100_000,
  });
  const pool = await mkModelPool({ cachedInputCreditsPer1m: 500_000 });
  const poolProvider = await mkProvider(upstream.baseUrl);
  const member = await mkModel(poolProvider.id, {
    poolId: pool.id,
    providerCost: 200_000,
    providerCostCached: 100_000,
  });
  await mkPool(member.id, poolProvider.id, { providerModelId: 'up/p5-anth-stream', priority: 1 });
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
        const res = await messages(rawKey, {
          model: item.requestedModel,
          max_tokens: 500,
          stream: true,
          messages: userMsg,
        });
        assert.equal(res.status, 200, item.label);
        assert.equal(res.headers.get('x-morphic-charge'), null, `${item.label}: stream has no charge header`);
        const text = await res.text();
        const payloads = phase5AnthropicSsePayloads(text);
        const delta = payloads.find((payload) => payload.type === 'message_delta') as
          | { usage?: { charge_credits?: number } }
          | undefined;
        assert.ok(delta, `${item.label}: message_delta present`);
        const charge = delta!.usage?.charge_credits;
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
