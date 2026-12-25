import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractClientIp } from '../../src/lib/client-ip.ts';

function headers(map: Record<string, string>) {
  return new Headers(map);
}

test('ignores spoofed leftmost X-Forwarded-For entry and uses rightmost hop', () => {
  const ip = extractClientIp(headers({ 'x-forwarded-for': '1.2.3.4, 203.0.113.9' }), {});
  assert.equal(ip, '203.0.113.9');
});

test('prefers x-nf-client-connection-ip when NETLIFY is set', () => {
  const ip = extractClientIp(
    headers({
      'x-nf-client-connection-ip': '198.51.100.7',
      'x-forwarded-for': '1.2.3.4, 203.0.113.9',
    }),
    { NETLIFY: 'true' },
  );
  assert.equal(ip, '198.51.100.7');
});

test('prefers x-nf-client-connection-ip when SITE_ID is set (Netlify runtime)', () => {
  const ip = extractClientIp(
    headers({
      'x-nf-client-connection-ip': '198.51.100.8',
      'x-forwarded-for': '1.2.3.4, 203.0.113.9',
    }),
    { SITE_ID: 'site-123' },
  );
  assert.equal(ip, '198.51.100.8');
});

test('prefers x-nf-client-connection-ip when TRUST_NETLIFY_IP=1', () => {
  const ip = extractClientIp(
    headers({
      'x-nf-client-connection-ip': '198.51.100.9',
      'x-forwarded-for': '1.2.3.4, 203.0.113.9',
    }),
    { TRUST_NETLIFY_IP: '1' },
  );
  assert.equal(ip, '198.51.100.9');
});

test('ignores x-nf-client-connection-ip when no Netlify indicator is set', () => {
  const ip = extractClientIp(
    headers({
      'x-nf-client-connection-ip': '198.51.100.7',
      'x-forwarded-for': '203.0.113.9',
    }),
    {},
  );
  assert.equal(ip, '203.0.113.9');
});

test('trusts cf-connecting-ip only when TRUST_CF_CONNECTING_IP=1', () => {
  const h = headers({
    'cf-connecting-ip': '192.0.2.55',
    'x-forwarded-for': '203.0.113.9',
  });
  assert.equal(extractClientIp(h, {}), '203.0.113.9');
  assert.equal(extractClientIp(h, { TRUST_CF_CONNECTING_IP: '1' }), '192.0.2.55');
});
