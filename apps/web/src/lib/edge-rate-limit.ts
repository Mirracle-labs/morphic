export type RateLimitScope = 'api' | 'page';

const ipRateLimitMap = new Map<string, { count: number; expiresAt: number }>();

function cleanExpiredLimits(now: number) {
  if (ipRateLimitMap.size > 2000) {
    for (const [key, entry] of ipRateLimitMap.entries()) {
      if (entry.expiresAt <= now) {
        ipRateLimitMap.delete(key);
      }
    }
  }
}

/** Each scope has its own count, so page loads and prefetches cannot use up the API allowance. */
export function checkEdgeRateLimit(
  scope: RateLimitScope,
  ip: string,
  maxRequests: number,
  windowSeconds: number,
  now: number = Date.now(),
): boolean {
  cleanExpiredLimits(now);

  const key = `${scope}:${ip}:${Math.floor(now / (windowSeconds * 1000))}`;
  const entry = ipRateLimitMap.get(key);

  if (!entry || entry.expiresAt <= now) {
    ipRateLimitMap.set(key, { count: 1, expiresAt: now + windowSeconds * 1000 });
    return true;
  }

  if (entry.count >= maxRequests) {
    return false;
  }

  entry.count += 1;
  return true;
}
