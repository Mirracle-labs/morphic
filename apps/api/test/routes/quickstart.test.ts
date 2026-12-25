import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { db, schema as s } from '@morphic/db';
import { inArray } from 'drizzle-orm';
import { app } from '../../src/app';
import { invalidateRouterCache } from '../../src/domain/router';
import { resetQuickstartCacheForTests } from '../../src/routes/quickstart';

process.env.TEST_UPSTREAM_KEY = process.env.TEST_UPSTREAM_KEY || 'sk-test';

const created = {
  providerIds: [] as string[],
  modelIds: [] as string[],
  poolEntryIds: [] as string[],
  modelPoolIds: [] as string[],
};

const tag = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
const poolSlug = (prefix: string) => `${prefix}-${tag()}`;

async function mkProvider() {
  const [provider] = await db
    .insert(s.providers)
    .values({
      name: `qs-${tag()}`,
      baseUrl: 'http://127.0.0.1:1',
      credentialReference: 'env:TEST_UPSTREAM_KEY',
      status: 'active',
    })
    .returning();
  created.providerIds.push(provider!.id);
  return provider!;
}

async function mkModel(providerId: string, values: Partial<typeof s.models.$inferInsert> = {}) {
  const [model] = await db
    .insert(s.models)
    .values({
      providerId,
      publicModelId: `qs-model-${tag()}`,
      providerModelId: `upstream/qs-${tag()}`,
      displayName: 'QS Model',
      contextLength: 8192,
      inputCreditsPer1m: 1_000_000,
      outputCreditsPer1m: 1_000_000,
      providerCostInputPer1m: 200_000,
      providerCostOutputPer1m: 200_000,
      ...values,
    })
    .returning();
  created.modelIds.push(model!.id);
  return model!;
}

async function mkModelPool(slug: string, values: Partial<typeof s.modelPools.$inferInsert> = {}) {
  const [pool] = await db
    .insert(s.modelPools)
    .values({
      slug,
      displayName: 'QS Pool',
      inputCreditsPer1m: 1_000_000,
      outputCreditsPer1m: 1_000_000,
      status: 'active',
      ...values,
    })
    .returning();
  created.modelPoolIds.push(pool!.id);
  return pool!;
}

async function mkEligiblePool(opts: {
  slug: string;
  displayName?: string;
  contextLength?: number;
  capabilities?: string[];
  status?: 'active' | 'inactive';
}) {
  const provider = await mkProvider();
  const pool = await mkModelPool(opts.slug, { displayName: opts.displayName ?? 'QS Pool', status: opts.status ?? 'active' });
  const member = await mkModel(provider.id, {
    poolId: pool.id,
    contextLength: opts.contextLength ?? 20_000,
    capabilities: opts.capabilities ?? [],
  });
  const [entry] = await db
    .insert(s.modelProviderPool)
    .values({
      modelId: member.id,
      providerId: provider.id,
      providerModelId: `up/${opts.slug}`,
      priority: 1,
      isEnabled: true,
      supportsTools: true,
      supportsVision: true,
      costInputPer1m: 200_000,
      costOutputPer1m: 200_000,
      maxOutputTokens: 32_768,
    })
    .returning();
  created.poolEntryIds.push(entry!.id);
  invalidateRouterCache();
  return { pool, member, provider, entry: entry! };
}

after(async () => {
  resetQuickstartCacheForTests();
  invalidateRouterCache();
  if (created.poolEntryIds.length) {
    await db.delete(s.modelProviderPool).where(inArray(s.modelProviderPool.id, created.poolEntryIds));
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

test('GET /quickstart/opencode.sh returns bash script with correct headers and base URL', async () => {
  // Base URL comes from NEXT_PUBLIC_GATEWAY_URL, else the request origin.
  delete process.env.NEXT_PUBLIC_GATEWAY_URL;
  const res = await app.request('https://morphic-api.web.id/quickstart/opencode.sh');

  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/x-shellscript; charset=utf-8');

  const text = await res.text();
  assert.ok(text.includes('#!/usr/bin/env bash'));
  assert.ok(text.includes('https://morphic-api.web.id/v1'));
  assert.ok(text.includes('opencode.json'));
});

test('GET /quickstart/opencode.ps1 returns PowerShell script with correct headers and base URL', async () => {
  const res = await app.request('/quickstart/opencode.ps1', {
    headers: {
      host: 'morphic-api.web.id',
      'x-forwarded-proto': 'https',
    },
  });

  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/plain; charset=utf-8');

  const text = await res.text();
  assert.ok(text.includes('opencode quickstart for Windows'));
  assert.ok(text.includes('https://morphic-api.web.id/v1'));
  assert.ok(text.includes('opencode.json'));
  // The default is the first ready DeepSeek model, else the first ready model: whatever the DB holds.
  assert.match(text, /model = 'morphic\/[^']+'/);
});


test('GET /.well-known/opencode: login command + remote provider config, key stays a placeholder', async () => {
  delete process.env.NEXT_PUBLIC_GATEWAY_URL;
  for (const [path, shell] of [['/.well-known/opencode', 'sh'], ['/windows/.well-known/opencode', 'powershell']] as const) {
    const res = await app.request(`https://morphic-api.web.id${path}`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.auth.env, 'MORPHIC_API_KEY');
    assert.equal(body.auth.command[0], shell);
    if (shell === 'powershell') {
      assert.ok(body.auth.command.join(' ').includes("Read-Host 'Morphic API key (mp-...)'"));
    }
    const provider = body.config.provider.morphic;
    assert.equal(provider.npm, '@ai-sdk/openai-compatible');
    assert.equal(provider.options.baseURL, 'https://morphic-api.web.id/v1');
    // opencode substitutes the stored key locally; the gateway never sees or serves it.
    assert.equal(provider.options.apiKey, '{env:MORPHIC_API_KEY}');
    for (const m of Object.values(provider.models) as { limit: { context: number; output: number } }[]) {
      assert.ok(m.limit.output > 0 && m.limit.output <= m.limit.context);
    }
    // Nothing credential-shaped besides that placeholder.
    assert.ok(!JSON.stringify(body).replaceAll('{env:MORPHIC_API_KEY}', '').match(/encrypted|credential|env:/i));
    // Without NEXT_PUBLIC_GATEWAY_URL, response must not be cached publicly by shared CDNs.
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    assert.match(res.headers.get('vary') ?? '', /Host, X-Forwarded-Proto/);
  }
});

test('BUG-03: rejects malicious x-forwarded-proto and ignores spoofed x-forwarded-host', async () => {
  const origGateway = process.env.NEXT_PUBLIC_GATEWAY_URL;
  delete process.env.NEXT_PUBLIC_GATEWAY_URL;
  try {
    const bashRes = await app.request('http://morphic-api.web.id/quickstart/opencode.sh', {
      headers: {
        host: 'morphic-api.web.id',
        'x-forwarded-host': 'evil.attacker.example',
        'x-forwarded-proto': 'https"; touch /tmp/pwned #',
      },
    });
    assert.equal(bashRes.status, 200);
    const bashText = await bashRes.text();
    assert.ok(!bashText.includes('pwned'));
    assert.ok(!bashText.includes('evil.attacker.example'));
    assert.ok(bashText.includes('http://morphic-api.web.id/v1'));

    const psRes = await app.request('https://morphic-api.web.id/quickstart/opencode.ps1', {
      headers: {
        host: 'morphic-api.web.id',
        'x-forwarded-host': 'evil.attacker.example',
        'x-forwarded-proto': "https'; Invoke-Expression 'calc' #",
      },
    });
    assert.equal(psRes.status, 200);
    const psText = await psRes.text();
    assert.ok(!psText.includes('Invoke-Expression'));
    assert.ok(!psText.includes('evil.attacker.example'));
    assert.ok(psText.includes('https://morphic-api.web.id/v1'));

    const wkRes = await app.request('https://morphic-api.web.id/.well-known/opencode', {
      headers: {
        host: 'morphic-api.web.id',
        'x-forwarded-host': 'evil.attacker.example',
      },
    });
    assert.equal(wkRes.status, 200);
    const wkBody = await wkRes.json();
    assert.equal(wkBody.config.provider.morphic.options.baseURL, 'https://morphic-api.web.id/v1');

    // When NEXT_PUBLIC_GATEWAY_URL is pinned, shared public caching is safe.
    process.env.NEXT_PUBLIC_GATEWAY_URL = 'https://gateway.morphic.example';
    const pinnedRes = await app.request('https://morphic-api.web.id/.well-known/opencode', {
      headers: { 'x-forwarded-host': 'evil.attacker.example' },
    });
    assert.equal(pinnedRes.status, 200);
    assert.equal(pinnedRes.headers.get('cache-control'), 'public, max-age=60');
    const pinnedBody = await pinnedRes.json();
    assert.equal(pinnedBody.config.provider.morphic.options.baseURL, 'https://gateway.morphic.example/v1');
  } finally {
    if (origGateway !== undefined) process.env.NEXT_PUBLIC_GATEWAY_URL = origGateway;
    else delete process.env.NEXT_PUBLIC_GATEWAY_URL;
  }
});


test('quickstart and well-known include active routable pools and skip inactive/ineligible pools', async () => {
  const slug = poolSlug('qs-pool');
  const inactiveSlug = poolSlug('qs-off');
  const emptySlug = poolSlug('qs-empty');
  await mkEligiblePool({
    slug,
    displayName: 'Flash Uncensored',
    contextLength: 20_000,
    capabilities: ['reasoning', 'vision', 'multimodal'],
  });
  await mkEligiblePool({ slug: inactiveSlug, displayName: 'Inactive Pool', status: 'inactive' });
  await mkModelPool(emptySlug, { displayName: 'Empty Pool' });
  invalidateRouterCache();
  resetQuickstartCacheForTests();

  try {
    const bashRes = await app.request('https://morphic-api.web.id/quickstart/opencode.sh');
    assert.equal(bashRes.status, 200);
    const bashText = await bashRes.text();
    assert.ok(bashText.includes(`"${slug}"`), 'active pool slug appears in opencode.sh');
    assert.ok(bashText.includes('Flash Uncensored'), 'active pool display name appears in opencode.sh');
    assert.ok(!bashText.includes(inactiveSlug), 'inactive pool is not in opencode.sh');
    assert.ok(!bashText.includes(emptySlug), 'pool with no eligible member is not in opencode.sh');

    const psRes = await app.request('/quickstart/opencode.ps1', {
      headers: { host: 'morphic-api.web.id', 'x-forwarded-proto': 'https' },
    });
    assert.equal(psRes.status, 200);
    const psText = await psRes.text();
    assert.ok(psText.includes(`"${slug}"`), 'active pool slug appears in opencode.ps1');
    assert.ok(psText.includes('Flash Uncensored'), 'active pool display name appears in opencode.ps1');
    assert.ok(!psText.includes(inactiveSlug), 'inactive pool is not in opencode.ps1');
    assert.ok(!psText.includes(emptySlug), 'pool with no eligible member is not in opencode.ps1');

    for (const path of ['/.well-known/opencode', '/windows/.well-known/opencode']) {
      const res = await app.request(`https://morphic-api.web.id${path}`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        config: { provider: { morphic: { models: Record<string, {
          name: string;
          limit: { context: number; output: number };
          reasoning: boolean;
          tool_call: boolean;
          attachment: boolean;
        }> } } };
      };
      const models = body.config.provider.morphic.models;
      const entry = models[slug];
      assert.ok(entry, `${path} includes the active pool`);
      assert.equal(entry.name, 'Flash Uncensored');
      assert.equal(entry.limit.context, 20_000);
      assert.ok(entry.limit.output > 0 && entry.limit.output <= entry.limit.context);
      assert.ok(entry.limit.output <= Math.min(Number(process.env.HARD_RESERVE_CAP ?? 16_384), 20_000));
      assert.equal(entry.reasoning, true);
      assert.equal(entry.tool_call, true);
      assert.equal(entry.attachment, true);
      assert.equal(models[inactiveSlug], undefined, `${path} skips inactive pool`);
      assert.equal(models[emptySlug], undefined, `${path} skips pool with no eligible member`);
    }
  } finally {
    resetQuickstartCacheForTests();
  }
});

test('quickstart and well-known keep the model publicModelId when a pool slug collides', async () => {
  const slug = poolSlug('qs-collision');
  await mkEligiblePool({ slug, displayName: 'Colliding Pool Loses' });
  const provider = await mkProvider();
  const collidingModel = await mkModel(provider.id, {
    publicModelId: slug,
    displayName: 'Colliding Model Wins',
    contextLength: 12_345,
    capabilities: ['reasoning'],
  });
  invalidateRouterCache();
  resetQuickstartCacheForTests();

  try {
    const bashText = await (await app.request('/quickstart/opencode.sh')).text();
    assert.ok(bashText.includes('Colliding Model Wins'));
    assert.ok(!bashText.includes('Colliding Pool Loses'));

    const psText = await (await app.request('/quickstart/opencode.ps1')).text();
    assert.ok(psText.includes('Colliding Model Wins'));
    assert.ok(!psText.includes('Colliding Pool Loses'));

    for (const path of ['/.well-known/opencode', '/windows/.well-known/opencode']) {
      const body = (await (await app.request(`https://morphic-api.web.id${path}`)).json()) as {
        config: { provider: { morphic: { models: Record<string, { name: string; limit: { context: number; output: number }; reasoning: boolean }> } } };
      };
      const entry = body.config.provider.morphic.models[slug];
      assert.ok(entry, `${path} keeps the model entry`);
      assert.equal(entry.name, 'Colliding Model Wins');
      assert.equal(entry.limit.context, collidingModel.contextLength);
      assert.equal(entry.reasoning, true);
      assert.equal(entry.limit.output, Math.min(Number(process.env.HARD_RESERVE_CAP ?? 16_384), 12_345));
    }
  } finally {
    resetQuickstartCacheForTests();
  }
});

test('GET /.well-known/opencode auth.command handles non-TTY environments without /dev/tty errors', async () => {
  const res = await app.request('https://morphic-api.web.id/.well-known/opencode');
  assert.equal(res.status, 200);
  const body = (await res.json()) as { auth: { command: string[]; env: string } };
  const [cmd, ...args] = body.auth.command;

  const baseEnv = { ...process.env };
  delete baseEnv.MORPHIC_API_KEY;

  const runDetached = (env: NodeJS.ProcessEnv) =>
    spawnSync('setsid', [cmd!, ...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
    });

  const missing = runDetached(baseEnv);
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, '');
  assert.ok(!missing.stderr.includes('cannot open /dev/tty'));
  assert.ok(missing.stderr.includes('MORPHIC_API_KEY'));

  const whitespace = runDetached({ ...baseEnv, MORPHIC_API_KEY: '   \t  ' });
  assert.equal(whitespace.status, 1);
  assert.equal(whitespace.stdout, '');
  assert.ok(!whitespace.stderr.includes('cannot open /dev/tty'));

  const present = runDetached({ ...baseEnv, MORPHIC_API_KEY: 'mp-test-key-123' });
  assert.equal(present.status, 0);
  assert.equal(present.stdout, 'mp-test-key-123');
  assert.equal(present.stderr, '');
});
