import { createHash } from 'node:crypto';
import type { Redis } from 'ioredis';
import { redis } from '../lib/infra/redis';

/**
 * Pooling Phase 4: per-pool share counters and sticky member selection.
 *
 * Shared Redis when `REDIS_URL` is set, otherwise bounded process-local Maps.
 * Every backend call is fail-open: an error/timeout is treated as "no data" and
 * never fails a request. The shared Redis client already sets `commandTimeout`.
 */

export const SHARE_BUCKET_MS = 5 * 60_000;
export const SHARE_BUCKET_SECONDS = 300;
/** Admin max is 1440 minutes; clamp shares to 288 five-minute buckets = 24 hours. */
export const MAX_SHARE_WINDOW_MINUTES = 1440;
export const MAX_SHARE_BUCKETS = 288;
const EXPIRED_SWEEP_LIMIT = 16;
/** Fixed truncation length (UTF-16 code units) for each sticky prompt text before hashing. */
export const STICKY_TEXT_MAX_CHARS = 4096;
/**
 * In-memory state bounds. 50,000 entries per map is a small single-process memory
 * footprint (a few MiB at most) while covering high-traffic multi-pool windows;
 * the oldest inserted entries are evicted past the bound so memory cannot grow forever.
 */
export const MAX_SHARE_ENTRIES = 50_000;
export const MAX_STICKY_ENTRIES = 50_000;

const WARN_INTERVAL_MS = 10_000;
const lastWarnAt = new Map<string, number>();

function warnFailOpen(operation: string, error: unknown): void {
  const now = Date.now();
  const last = lastWarnAt.get(operation) ?? 0;
  if (now - last < WARN_INTERVAL_MS) return;
  lastWarnAt.set(operation, now);
  const message = error instanceof Error ? error.message : String(error);
  console.warn(`[pool-state] ${operation} failed — failing open: ${message}`);
}

export interface PoolStateStore {
  getMany(keys: readonly string[], nowMs?: number): Promise<Array<string | null>>;
  incrementMany(keys: readonly string[], ttlSeconds: number, nowMs?: number): Promise<void>;
  getOne(key: string, nowMs?: number): Promise<string | null>;
  setOne(key: string, value: string, ttlSeconds: number, nowMs?: number): Promise<void>;
}

export interface MemoryPoolStateStoreOptions {
  maxShareEntries?: number;
  maxStickyEntries?: number;
}

export interface MemoryPoolStateStore extends PoolStateStore {
  clear(): void;
  entryCounts(): { share: number; sticky: number };
}

interface Expiring {
  expiresAt: number;
}

function trimBoundedMap<T extends Expiring>(map: Map<string, T>, maxEntries: number, nowMs: number): void {
  if (map.size <= maxEntries) return;
  // Bounded sweep: inspect at most the 16 oldest entries for expiry; avoid an O(size) scan per insert.
  let inspected = 0;
  for (const [key, entry] of map) {
    if (map.size <= maxEntries || inspected >= EXPIRED_SWEEP_LIMIT) break;
    inspected += 1;
    if (entry.expiresAt <= nowMs) map.delete(key);
  }
  // Insertion order tracks age (updates re-insert), so oldest eviction is O(1) per excess entry.
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function createMemoryPoolStateStore(
  options: MemoryPoolStateStoreOptions = {},
): MemoryPoolStateStore {
  const maxShare = Math.max(1, Math.floor(options.maxShareEntries ?? MAX_SHARE_ENTRIES));
  const maxSticky = Math.max(1, Math.floor(options.maxStickyEntries ?? MAX_STICKY_ENTRIES));
  const share = new Map<string, Expiring & { count: number }>();
  const sticky = new Map<string, Expiring & { value: string }>();

  const liveShare = (key: string, nowMs: number) => {
    const entry = share.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= nowMs) {
      share.delete(key);
      return null;
    }
    return entry;
  };

  const liveSticky = (key: string, nowMs: number) => {
    const entry = sticky.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= nowMs) {
      sticky.delete(key);
      return null;
    }
    return entry;
  };

  return {
    async getMany(keys, nowMs = Date.now()) {
      return keys.map((key) => {
        const entry = liveShare(key, nowMs);
        return entry ? String(entry.count) : null;
      });
    },
    async incrementMany(keys, ttlSeconds, nowMs = Date.now()) {
      const ttl = Math.max(1, Math.floor(ttlSeconds));
      const expiresAt = nowMs + ttl * 1000;
      for (const key of keys) {
        const current = liveShare(key, nowMs);
        const count = (current?.count ?? 0) + 1;
        // Re-insert so the updated key becomes newest for oldest-first eviction.
        share.delete(key);
        share.set(key, { count, expiresAt });
        trimBoundedMap(share, maxShare, nowMs);
      }
    },
    async getOne(key, nowMs = Date.now()) {
      return liveSticky(key, nowMs)?.value ?? null;
    },
    async setOne(key, value, ttlSeconds, nowMs = Date.now()) {
      if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) return;
      sticky.delete(key);
      sticky.set(key, { value, expiresAt: nowMs + Math.max(1, Math.floor(ttlSeconds)) * 1000 });
      trimBoundedMap(sticky, maxSticky, nowMs);
    },
    clear() {
      share.clear();
      sticky.clear();
    },
    entryCounts() {
      return { share: share.size, sticky: sticky.size };
    },
  };
}

type RedisPoolStateClient = Pick<Redis, 'mget' | 'multi' | 'get' | 'set'>;

export function createRedisPoolStateStore(client: RedisPoolStateClient): PoolStateStore {
  return {
    async getMany(keys) {
      if (keys.length === 0) return [];
      try {
        const keyList = [...keys];
        const values = await client.mget(keyList);
        return keyList.map((_, index) => values[index] ?? null);
      } catch (error) {
        warnFailOpen('mget', error);
        return keys.map(() => null);
      }
    },
    async incrementMany(keys, ttlSeconds) {
      if (keys.length === 0) return;
      const ttl = Math.max(1, Math.floor(ttlSeconds));
      try {
        const multi = client.multi();
        for (const key of keys) {
          multi.incr(key).expire(key, ttl);
        }
        const results = await multi.exec();
        if (Array.isArray(results)) {
          for (const item of results) {
            if (Array.isArray(item) && item[0]) throw item[0];
          }
        }
      } catch (error) {
        warnFailOpen('incrementMany', error);
      }
    },
    async getOne(key) {
      try {
        return await client.get(key);
      } catch (error) {
        warnFailOpen('get', error);
        return null;
      }
    },
    async setOne(key, value, ttlSeconds) {
      if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) return;
      const ttl = Math.max(1, Math.floor(ttlSeconds));
      try {
        await client.set(key, value, 'EX', ttl);
      } catch (error) {
        warnFailOpen('set', error);
      }
    },
  };
}

const defaultStore: PoolStateStore = redis
  ? createRedisPoolStateStore(redis)
  : createMemoryPoolStateStore();
let store: PoolStateStore = defaultStore;

/** Test-only seam: swap the backend, or pass null to restore the process default. */
export function setPoolStateStoreForTests(next: PoolStateStore | null): void {
  store = next ?? defaultStore;
}

/** Test helper: clear the active in-memory store when it supports it. */
export function resetPoolStateForTests(): void {
  const clearable = store as Partial<MemoryPoolStateStore>;
  if (typeof clearable.clear === 'function') clearable.clear();
}

export function resetPoolStateWarnLimiterForTests(): void {
  lastWarnAt.clear();
}

// ── Share cap buckets ─────────────────────────────────────────────────────────

export function shareBucketStart(nowMs: number): number {
  return Math.floor(nowMs / SHARE_BUCKET_MS) * SHARE_BUCKET_MS;
}

/** Buckets covering the window, including the current bucket (ceil(window / 5 min)). */
export function shareBucketStarts(windowMinutes: number, nowMs: number): number[] {
  const minutes = Math.min(
    MAX_SHARE_WINDOW_MINUTES,
    Number.isFinite(windowMinutes) && windowMinutes > 0 ? windowMinutes : 1,
  );
  // At most 288 buckets = 24 hours (5-minute buckets), protecting Redis MGET/key allocation from bad configs.
  const bucketCount = Math.min(
    MAX_SHARE_BUCKETS,
    Math.max(1, Math.ceil((minutes * 60_000) / SHARE_BUCKET_MS)),
  );
  const current = shareBucketStart(nowMs);
  return Array.from({ length: bucketCount }, (_, index) => current - index * SHARE_BUCKET_MS);
}

export function shareMemberKey(poolId: string, modelId: string, bucketStart: number): string {
  return `pool-share:${poolId}:${modelId}:${bucketStart}`;
}

export function shareTotalKey(poolId: string, bucketStart: number): string {
  return `pool-share:${poolId}:total:${bucketStart}`;
}

function parseCount(value: string | null | undefined): number {
  if (value === null || value === undefined || value === '') return 0;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export interface PoolShareCounts {
  total: number;
  byModel: Record<string, number>;
}

export async function readPoolShareCounts(input: {
  poolId: string;
  modelIds: readonly string[];
  shareWindowMinutes: number;
  nowMs?: number;
}): Promise<PoolShareCounts> {
  const nowMs = input.nowMs ?? Date.now();
  const modelIds = [...new Set(input.modelIds)];
  const byModel: Record<string, number> = {};
  for (const modelId of modelIds) byModel[modelId] = 0;
  if (modelIds.length === 0) return { total: 0, byModel };

  const buckets = shareBucketStarts(input.shareWindowMinutes, nowMs);
  const keys: string[] = [];
  for (const bucket of buckets) {
    keys.push(shareTotalKey(input.poolId, bucket));
    for (const modelId of modelIds) keys.push(shareMemberKey(input.poolId, modelId, bucket));
  }

  let values: Array<string | null>;
  try {
    // One MGET for all buckets (pool total + every member).
    values = await store.getMany(keys, nowMs);
  } catch (error) {
    warnFailOpen('getMany', error);
    values = keys.map(() => null);
  }

  const counts: PoolShareCounts = { total: 0, byModel };
  let index = 0;
  for (let bucketIndex = 0; bucketIndex < buckets.length; bucketIndex += 1) {
    counts.total += parseCount(values[index++]);
    for (const modelId of modelIds) {
      counts.byModel[modelId] = (counts.byModel[modelId] ?? 0) + parseCount(values[index++]);
    }
  }
  return counts;
}

export function isPoolMemberOverShareCap(input: {
  memberCount: number;
  poolTotal: number;
  maxShareBps: number;
  minSample: number;
}): boolean {
  if (input.poolTotal < input.minSample) return false;
  return input.memberCount * 10_000 > input.poolTotal * input.maxShareBps;
}

/** Fire-and-forget after a successful (success/partial) pool serve. */
export async function recordPoolShareServe(input: {
  poolId: string;
  modelId: string;
  shareWindowMinutes: number;
  nowMs?: number;
}): Promise<void> {
  const nowMs = input.nowMs ?? Date.now();
  const windowMinutes = Math.min(
    MAX_SHARE_WINDOW_MINUTES,
    Number.isFinite(input.shareWindowMinutes) && input.shareWindowMinutes > 0
      ? input.shareWindowMinutes
      : 1,
  );
  const ttlSeconds = windowMinutes * 60 + SHARE_BUCKET_SECONDS;
  const bucket = shareBucketStart(nowMs);
  const keys = [
    shareMemberKey(input.poolId, input.modelId, bucket),
    shareTotalKey(input.poolId, bucket),
  ];
  try {
    await store.incrementMany(keys, ttlSeconds, nowMs);
  } catch (error) {
    warnFailOpen('incrementMany', error);
  }
}

// ── Sticky routing ────────────────────────────────────────────────────────────

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function truncateStickyText(text: string): string {
  return text.slice(0, STICKY_TEXT_MAX_CHARS);
}

function appendBoundedText(existing: string, addition: string, limit = STICKY_TEXT_MAX_CHARS): string {
  if (!addition || existing.length >= limit) return existing;
  const separator = existing.length > 0 ? '\n' : '';
  const room = limit - existing.length;
  if (separator.length >= room) return existing + separator.slice(0, room);
  return existing + separator + addition.slice(0, room - separator.length);
}

export function buildPoolStickyKey(input: {
  poolId: string;
  apiKeyId: string;
  sessionId?: string | null;
  systemText?: string | null;
  userText?: string | null;
}): string | undefined {
  const sessionId = input.sessionId?.trim();
  const rawSystem = input.systemText ?? '';
  const rawUser = input.userText ?? '';
  if (!sessionId && rawSystem === '' && rawUser === '') return undefined;
  if (sessionId) {
    return `sticky:${input.poolId}:${input.apiKeyId}:s:${sha256Hex(sessionId)}`;
  }
  const systemText = truncateStickyText(rawSystem);
  const userText = truncateStickyText(rawUser);
  return `sticky:${input.poolId}:${input.apiKeyId}:p:${sha256Hex(`${systemText}\0${userText}`)}`;
}

/** Extract only string content or text parts (never images/base64), stopping at the truncation length. */
export function extractStickyText(content: unknown, maxChars = STICKY_TEXT_MAX_CHARS): string {
  if (typeof content === 'string') return content.slice(0, maxChars);
  if (!Array.isArray(content)) return '';
  let out = '';
  for (const part of content) {
    if (out.length >= maxChars) break;
    let text = '';
    if (typeof part === 'string') {
      text = part;
    } else if (typeof part === 'object' && part !== null) {
      const record = part as { type?: unknown; text?: unknown };
      if (
        (record.type === 'text' || record.type === 'input_text' || record.type === 'output_text') &&
        typeof record.text === 'string'
      ) {
        text = record.text;
      }
    }
    if (!text) continue;
    out = appendBoundedText(out, text, maxChars);
  }
  return out;
}

export function stickyTextsFromOpenAiMessages(messages: unknown): {
  systemText: string;
  userText: string;
} {
  if (!Array.isArray(messages)) return { systemText: '', userText: '' };
  let systemText = '';
  let userText = '';
  let foundUser = false;
  for (const raw of messages) {
    if (typeof raw !== 'object' || raw === null) continue;
    const message = raw as { role?: unknown; content?: unknown };
    if (message.role === 'system' || message.role === 'developer') {
      if (systemText.length < STICKY_TEXT_MAX_CHARS) {
        const text = extractStickyText(message.content);
        if (text) systemText = appendBoundedText(systemText, text);
      }
    } else if (message.role === 'user' && !foundUser) {
      foundUser = true;
      userText = extractStickyText(message.content);
    }
    if (foundUser && systemText.length >= STICKY_TEXT_MAX_CHARS) break;
  }
  return { systemText, userText };
}

export function stickyTextsFromAnthropicRequest(request: {
  system?: unknown;
  messages?: unknown;
}): { systemText: string; userText: string } {
  const systemText = extractStickyText(request.system);
  let userText = '';
  if (Array.isArray(request.messages)) {
    for (const raw of request.messages) {
      if (typeof raw !== 'object' || raw === null) continue;
      const message = raw as { role?: unknown; content?: unknown };
      if (message.role === 'user') {
        userText = extractStickyText(message.content);
        break;
      }
    }
  }
  return { systemText, userText };
}

export async function readStickyModel(
  stickyKey: string,
  nowMs = Date.now(),
): Promise<string | null> {
  try {
    const value = await store.getOne(stickyKey, nowMs);
    return value && value.length > 0 ? value : null;
  } catch (error) {
    warnFailOpen('getOne', error);
    return null;
  }
}

export async function writeStickyModel(
  stickyKey: string,
  modelId: string,
  ttlSeconds: number,
  nowMs = Date.now(),
): Promise<void> {
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) return;
  try {
    await store.setOne(stickyKey, modelId, ttlSeconds, nowMs);
  } catch (error) {
    warnFailOpen('setOne', error);
  }
}
