import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { sessionRateLimit } from '../../src/middleware/session-ratelimit';

// Redis keys outlive a run, so every run uses its own scope.
const RUN = `test-${process.pid}-${Date.now()}`;

function appFor(scope: string, limit: number) {
  const app = new Hono<{ Variables: { userSession: { userId: string } } }>();
  app.use('*', async (c, next) => {
    c.set('userSession', { userId: c.req.header('x-test-user') ?? 'nobody' });
    await next();
  });
  app.use('*', sessionRateLimit(`${RUN}-${scope}`, limit));
  app.get('/', (c) => c.text('ok'));
  return app;
}

const VERCEL_IP = '203.0.113.7';

function trustCfHeader(t: TestContext) {
  const before = process.env.TRUST_CF_CONNECTING_IP;
  process.env.TRUST_CF_CONNECTING_IP = '1';
  t.after(() => {
    if (before === undefined) delete process.env.TRUST_CF_CONNECTING_IP;
    else process.env.TRUST_CF_CONNECTING_IP = before;
  });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
}

const call = (app: ReturnType<typeof appFor>, user: string, ip: string) =>
  app.request('/', { headers: { 'x-test-user': user, 'cf-connecting-ip': ip } });

test('users behind the same IP do not share an allowance', async (t) => {
  trustCfHeader(t);
  const app = appFor('shared-ip', 2);
  for (const user of ['a', 'b', 'c']) {
    for (let i = 0; i < 2; i += 1) assert.equal((await call(app, user, VERCEL_IP)).status, 200);
  }
});

test('one user is still limited, also from another IP', async (t) => {
  trustCfHeader(t);
  const app = appFor('one-user', 2);
  assert.equal((await call(app, 'a', VERCEL_IP)).status, 200);
  assert.equal((await call(app, 'a', VERCEL_IP)).status, 200);
  const refused = await call(app, 'a', '198.51.100.9');
  assert.equal(refused.status, 429);
  assert.ok(Number(refused.headers.get('retry-after')) >= 1);
});
