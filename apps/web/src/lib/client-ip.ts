import { extractTrustedAdminIp } from '@morphic/shared/admin-rbac';

/**
 * Extract the client IP using anti-spoofing rules:
 * - On Netlify, prefer `x-nf-client-connection-ip` (set by Netlify's edge). Netlify does not inject
 *   `NETLIFY` into serverless function runtimes, so also check `SITE_ID` and `TRUST_NETLIFY_IP=1`.
 * - Otherwise delegate to `extractTrustedAdminIp`, which honors `cf-connecting-ip` only when
 *   `TRUST_CF_CONNECTING_IP=1`, takes the rightmost `x-forwarded-for` hop (immune to client
 *   left-prepend spoofing), and honors `x-real-ip` only when `TRUST_X_REAL_IP=1`.
 */
export function extractClientIp(
  headers: Pick<Headers, 'get'>,
  env: Record<string, string | undefined> = process.env,
): string {
  if (env.NETLIFY || env.SITE_ID || env.TRUST_NETLIFY_IP === '1') {
    const nf = headers.get('x-nf-client-connection-ip')?.trim();
    if (nf) return nf;
  }
  return extractTrustedAdminIp(headers, env);
}
