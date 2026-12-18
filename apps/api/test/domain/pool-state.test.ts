import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  buildPoolStickyKey,
  createMemoryPoolStateStore,
  createRedisPoolStateStore,
  extractStickyText,
  isPoolMemberOverShareCap,
  readPoolShareCounts,
  readStickyModel,
  recordPoolShareServe,
  resetPoolStateForTests,
  resetPoolStateWarnLimiterForTests,
  setPoolStateStoreForTests,
  SHARE_BUCKET_MS,
  shareBucketStart,
  shareBucketStarts,
  shareMemberKey,
  shareTotalKey,
  stickyTextsFromAnthropicRequest,
  stickyTextsFromOpenAiMessages,
  STICKY_TEXT_MAX_CHARS,
  writeStickyModel,
} from '../../src/domain/pool-state';

afterEach(() => {
  resetPoolStateForTests();
  setPoolStateStoreForTests(null);
  resetPoolStateWarnLimiterForTests();
});

test('memory store bucket math: 5-minute buckets cover the window and old buckets are excluded', async () => {
  const store = createMemoryPoolStateStore();
  setPoolStateStoreForTests(store);
  const now = 100 * SHARE_BUCKET_MS + 1234;
  assert.equal(shareBucketStart(now), 100 * SHARE_BUCKET_MS);
  assert.equal(shareBucketStarts(60, now).length, 12);
  assert.equal(shareBucketStarts(1, now).length, 1);
  assert.equal(shareBucketStarts(16, now).length, 4);
  assert.equal(shareBucketStarts(100_000, now).length, 288, 'window buckets clamp to 24 hours (288 five-minute buckets)');
  assert.equal(shareMemberKey('p', 'm', 0), 'pool-share:p:m:0');
  assert.equal(shareTotalKey('p', 0), 'pool-share:p:total:0');

  await recordPoolShareServe({ poolId: 'p', modelId: 'm1', shareWindowMinutes: 10, nowMs: now });
  await recordPoolShareServe({ poolId: 'p', modelId: 'm1', shareWindowMinutes: 10, nowMs: now });
  await recordPoolShareServe({ poolId: 'p', modelId: 'm2', shareWindowMinutes: 10, nowMs: now });
  // Previous bucket is in a 10-minute (2-bucket) window; two buckets ago is outside.
  await recordPoolShareServe({
    poolId: 'p',
    modelId: 'm1',
    shareWindowMinutes: 10,
    nowMs: now - SHARE_BUCKET_MS,
  });
  await recordPoolShareServe({
    poolId: 'p',
    modelId: 'm1',
    shareWindowMinutes: 10,
    nowMs: now - 2 * SHARE_BUCKET_MS,
  });

  const counts = await readPoolShareCounts({
    poolId: 'p',
    modelIds: ['m1', 'm2'],
    shareWindowMinutes: 10,
    nowMs: now,
  });
  assert.equal(counts.total, 4);
  assert.equal(counts.byModel.m1, 3);
  assert.equal(counts.byModel.m2, 1);

  assert.equal(isPoolMemberOverShareCap({ memberCount: 3, poolTotal: 4, maxShareBps: 5000, minSample: 4 }), true);
  assert.equal(isPoolMemberOverShareCap({ memberCount: 3, poolTotal: 3, maxShareBps: 5000, minSample: 4 }), false);
  assert.equal(isPoolMemberOverShareCap({ memberCount: 2, poolTotal: 4, maxShareBps: 5000, minSample: 4 }), false);
  assert.equal(isPoolMemberOverShareCap({ memberCount: 3, poolTotal: 4, maxShareBps: 7500, minSample: 4 }), false);
});

test('memory store expiry: bucket leaves the window before its TTL, then stored entries expire', async () => {
  const store = createMemoryPoolStateStore();
  setPoolStateStoreForTests(store);
  const now = 1_000_000;
  const bucket = shareBucketStart(now);
  const memberKey = shareMemberKey('p', 'm', bucket);
  const totalKey = shareTotalKey('p', bucket);
  await recordPoolShareServe({ poolId: 'p', modelId: 'm', shareWindowMinutes: 5, nowMs: now });
  // recordPoolShareServe TTL is window (300s) + one bucket (300s) = 600s.
  // (a) Visible inside the 5-minute (one-bucket) window while in the same bucket.
  let counts = await readPoolShareCounts({
    poolId: 'p',
    modelIds: ['m'],
    shareWindowMinutes: 5,
    nowMs: now + 1_000,
  });
  assert.equal(counts.total, 1);

  // (b) Once the clock moves to the next 5-minute bucket, the old bucket is outside the window.
  counts = await readPoolShareCounts({
    poolId: 'p',
    modelIds: ['m'],
    shareWindowMinutes: 5,
    nowMs: now + SHARE_BUCKET_MS,
  });
  assert.equal(counts.total, 0, 'old bucket no longer counted by the window');
  assert.deepEqual(
    await store.getMany([memberKey, totalKey], now + SHARE_BUCKET_MS),
    ['1', '1'],
    'entries still exist before their TTL expires',
  );

  // (c) After the TTL (ttlSeconds = 300 + 300 = 600), stored entries are gone.
  assert.deepEqual(
    await store.getMany([memberKey, totalKey], now + 600_000),
    [null, null],
    'stored bucket entries expired after TTL',
  );
  counts = await readPoolShareCounts({
    poolId: 'p',
    modelIds: ['m'],
    shareWindowMinutes: 5,
    nowMs: now + 600_000,
  });
  assert.equal(counts.total, 0);

  await writeStickyModel('sticky:p:k:s:hash', 'model-1', 10, now);
  assert.equal(await readStickyModel('sticky:p:k:s:hash', now + 9_999), 'model-1');
  assert.equal(await readStickyModel('sticky:p:k:s:hash', now + 10_000), null);
  assert.equal(store.entryCounts().sticky, 0);
});

test('memory store maps are bounded and evict the oldest entries past the fixed size', async () => {
  const store = createMemoryPoolStateStore({ maxShareEntries: 2, maxStickyEntries: 2 });
  setPoolStateStoreForTests(store);
  const now = 5000;
  await store.incrementMany(['s1'], 60, now);
  await store.incrementMany(['s2'], 50, now);
  // Updating s1 re-inserts it, so it becomes newer than s2; adding s3 evicts s2.
  await store.incrementMany(['s1'], 60, now);
  await store.incrementMany(['s3'], 40, now);
  assert.deepEqual(await store.getMany(['s1', 's2', 's3'], now), ['2', null, '1']);
  assert.equal(store.entryCounts().share, 2);

  await store.setOne('k1', 'v1', 60, now);
  await store.setOne('k2', 'v2', 50, now);
  await store.setOne('k1', 'v1b', 60, now);
  await store.setOne('k3', 'v3', 40, now);
  assert.deepEqual(await Promise.all([store.getOne('k1', now), store.getOne('k2', now), store.getOne('k3', now)]), [
    'v1b',
    null,
    'v3',
  ]);
  assert.equal(store.entryCounts().sticky, 2);
});

test('Redis-backed store fails open on a throwing client (no data, never rejects)', async () => {
  const throwing = {
    async mget() {
      throw new Error('mget down');
    },
    async get() {
      throw new Error('get down');
    },
    async set() {
      throw new Error('set down');
    },
    multi() {
      throw new Error('multi down');
    },
  };
  const store = createRedisPoolStateStore(
    throwing as unknown as Parameters<typeof createRedisPoolStateStore>[0],
  );
  assert.deepEqual(await store.getMany(['a', 'b']), [null, null]);
  await store.incrementMany(['a', 'b'], 60);
  assert.equal(await store.getOne('a'), null);
  await store.setOne('a', 'v', 60);
  setPoolStateStoreForTests(store);
  assert.deepEqual(
    await readPoolShareCounts({ poolId: 'p', modelIds: ['m'], shareWindowMinutes: 5 }),
    { total: 0, byModel: { m: 0 } },
  );
  assert.equal(await readStickyModel('sticky:p:k:s:h'), null);
  await recordPoolShareServe({ poolId: 'p', modelId: 'm', shareWindowMinutes: 5 });
  await writeStickyModel('sticky:p:k:s:h', 'model', 60);
});

test('writeStickyModel with ttl 0 and non-positive TTL performs no store write', async () => {
  const calls = { getMany: 0, incrementMany: 0, getOne: 0, setOne: 0 };
  setPoolStateStoreForTests({
    async getMany() {
      calls.getMany += 1;
      return [];
    },
    async incrementMany() {
      calls.incrementMany += 1;
    },
    async getOne() {
      calls.getOne += 1;
      return null;
    },
    async setOne() {
      calls.setOne += 1;
    },
  });
  await writeStickyModel('sticky:p:k:s:hash', 'model-1', 0);
  await writeStickyModel('sticky:p:k:s:hash', 'model-1', -5);
  assert.equal(calls.setOne, 0);
});

test('Redis-backed store fails open when multi().exec() returns per-command error tuples', async () => {
  let execCalls = 0;
  const client = {
    async mget(keys: string[]) {
      return keys.map(() => null);
    },
    async get() {
      return null;
    },
    async set() {
      return 'OK';
    },
    multi() {
      const chain = {
        incr() {
          return chain;
        },
        expire() {
          return chain;
        },
        async exec() {
          execCalls += 1;
          return [[new Error('ERR command failed'), null]];
        },
      };
      return chain;
    },
  };
  const store = createRedisPoolStateStore(
    client as unknown as Parameters<typeof createRedisPoolStateStore>[0],
  );
  await assert.doesNotReject(() => store.incrementMany(['a', 'b'], 60));
  assert.equal(execCalls, 1);
});

test('sticky key builder hashes session header or truncated system/user text and ignores images', () => {
  assert.equal(buildPoolStickyKey({ poolId: 'pool', apiKeyId: 'key', sessionId: '   ', systemText: '', userText: '' }), undefined);
  assert.equal(buildPoolStickyKey({ poolId: 'pool', apiKeyId: 'key' }), undefined);
  const sessionKey = buildPoolStickyKey({ poolId: 'pool', apiKeyId: 'key', sessionId: ' sess-1 ' });
  assert.equal(
    sessionKey,
    `sticky:pool:key:s:${createHash('sha256').update('sess-1').digest('hex')}`,
  );
  assert.equal(buildPoolStickyKey({ poolId: 'pool', apiKeyId: 'key', sessionId: 'sess-2' }) === sessionKey, false);

  const promptKey = buildPoolStickyKey({
    poolId: 'pool',
    apiKeyId: 'key',
    systemText: 'sys',
    userText: 'hello',
  });
  assert.equal(
    promptKey,
    `sticky:pool:key:p:${createHash('sha256').update('sys\0hello').digest('hex')}`,
  );
  assert.notEqual(
    promptKey,
    buildPoolStickyKey({ poolId: 'pool', apiKeyId: 'key', systemText: 'sys', userText: 'hello!' }),
  );

  const longPrefix = 'x'.repeat(STICKY_TEXT_MAX_CHARS);
  const truncatedA = buildPoolStickyKey({
    poolId: 'pool',
    apiKeyId: 'key',
    systemText: longPrefix + 'A',
    userText: 'u',
  });
  const truncatedB = buildPoolStickyKey({
    poolId: 'pool',
    apiKeyId: 'key',
    systemText: longPrefix + 'B',
    userText: 'u',
  });
  assert.equal(truncatedA, truncatedB, 'prompt text is truncated before hashing');

  assert.equal(
    extractStickyText([
      { type: 'text', text: 'a' },
      { type: 'image', source: { data: 'base64-secret' } },
      { type: 'text', text: 'b' },
    ]),
    'a\nb',
  );
  assert.equal(
    extractStickyText([
      { type: 'text', text: 'x'.repeat(STICKY_TEXT_MAX_CHARS) },
      { type: 'text', text: 'after-limit' },
    ]),
    'x'.repeat(STICKY_TEXT_MAX_CHARS),
    'text extraction stops once truncation length is reached',
  );
  assert.equal(
    stickyTextsFromOpenAiMessages([
      { role: 'system', content: 's'.repeat(STICKY_TEXT_MAX_CHARS + 10) },
      { role: 'system', content: 'ignored-system-suffix' },
      { role: 'user', content: 'u'.repeat(STICKY_TEXT_MAX_CHARS + 10) },
    ]).systemText,
    's'.repeat(STICKY_TEXT_MAX_CHARS),
  );
  assert.deepEqual(
    stickyTextsFromOpenAiMessages([
      { role: 'developer', content: 'sys1' },
      { role: 'system', content: [{ type: 'text', text: 'sys2' }] },
      { role: 'user', content: [{ type: 'text', text: 'first' }, { type: 'image_url', image_url: { url: 'data:...' } }] },
      { role: 'user', content: 'second' },
    ]),
    { systemText: 'sys1\nsys2', userText: 'first' },
  );
  assert.deepEqual(
    stickyTextsFromAnthropicRequest({
      system: [{ type: 'text', text: 'sys' }],
      messages: [
        { role: 'assistant', content: 'hi' },
        { role: 'user', content: [{ type: 'image', source: { data: 'secret' } }, { type: 'text', text: 'question' }] },
      ],
    }),
    { systemText: 'sys', userText: 'question' },
  );
});
