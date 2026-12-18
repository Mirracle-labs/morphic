import { createHash } from 'node:crypto';
import type { ResolvedRoute } from './route';
import { credentialCache } from './snapshot';

// Keys that were just rate limited or refused, skipped until the stored instant. Process-local: each API
// instance learns on its own, at the cost of one failed attempt. The map holds a hash, never the key.
const keyCooldownUntil = new Map<string, number>();
const keyCooldownId = (providerId: string, key: string) =>
  `${providerId}:${createHash('sha256').update(key).digest('base64url').slice(0, 22)}`;

/**
 * Skip this route's key for `ms`, so the next requests go straight to the provider's other keys. Returns
 * whether the provider still has a key that is not cooling: when it has none, the error was the provider's
 * (capacity, an unavailable model), not one key's, and the caller should count it against the provider.
 */
export function coolDownKey(route: Pick<ResolvedRoute, 'providerId' | 'credential'>, ms: number): boolean {
  if (!route.credential || !(ms > 0)) return false;
  const now = Date.now();
  keyCooldownUntil.set(keyCooldownId(route.providerId, route.credential), now + ms);
  if (keyCooldownUntil.size > 10_000) {
    for (const [id, until] of keyCooldownUntil) if (until <= now) keyCooldownUntil.delete(id);
  }
  return (credentialCache.get(route.providerId) ?? []).some((key) => !isCooling(route.providerId, key, now));
}

/** Test seam: forget every cooled key. */
export function resetKeyCooldownsForTests(): void {
  keyCooldownUntil.clear();
}

export function isCooling(providerId: string, key: string, now: number): boolean {
  const until = keyCooldownUntil.get(keyCooldownId(providerId, key));
  return until !== undefined && until > now;
}
