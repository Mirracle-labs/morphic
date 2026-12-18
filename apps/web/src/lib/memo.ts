// Short-lived in-process cache for admin aggregates: callers of one key share an in-flight promise and results live `ttlMs`
// (Dates stay Dates, unlike unstable_cache). Per server instance; move to Redis if admin traffic spans many instances.

const MAX_ENTRIES = 300;
const store = new Map<string, { at: number; ttl: number; value: Promise<unknown> }>();

export function memo<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
  const now = Date.now();
  const hit = store.get(key);
  if (hit && now - hit.at < hit.ttl) return hit.value as Promise<T>;

  const value = fn();
  store.delete(key); // re-insert so Map order stays oldest-first for eviction
  store.set(key, { at: now, ttl: ttlMs, value });
  // Failures are not cached: the next caller retries.
  value.catch(() => {
    if (store.get(key)?.value === value) store.delete(key);
  });
  if (store.size > MAX_ENTRIES) {
    // Map keeps insertion order, so the first keys are the oldest.
    for (const k of store.keys()) {
      store.delete(k);
      if (store.size <= MAX_ENTRIES) break;
    }
  }
  return value;
}

/** Drop cached entries whose key starts with `prefix` (after a write that changes them). */
export function invalidate(prefix: string) {
  for (const k of store.keys()) if (k.startsWith(prefix)) store.delete(k);
}
