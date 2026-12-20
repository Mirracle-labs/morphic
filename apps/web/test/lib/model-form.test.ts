import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseModelForm } from '../../src/lib/model-form.ts';

const form = (o: Record<string, string>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(o)) fd.set(k, v);
  return fd;
};

const VALID_PROVIDER_ID = '11111111-2222-3333-4444-555555555555';
const VALID_POOL_ID = '22222222-3333-4444-5555-666666666666';

const ok: Record<string, string> = {
  providerId: ` ${VALID_PROVIDER_ID} `,
  publicModelId: ' deepseek-v4 ',
  providerModelId: ' deepseek-chat ',
  displayName: ' DeepSeek V4 ',
  description: ' Fast model ',
  contextLength: '65536',
  capabilities: ' coding, reasoning, , coding , chat ',
  inputCreditsPer1m: '100',
  outputCreditsPer1m: '300',
};

test('parseModelForm: trims strings, defaults status to active, deduplicates capabilities', () => {
  const r = parseModelForm(form(ok));
  assert.ok('values' in r);
  assert.deepEqual(r.values, {
    providerId: VALID_PROVIDER_ID,
    publicModelId: 'deepseek-v4',
    providerModelId: 'deepseek-chat',
    displayName: 'DeepSeek V4',
    description: 'Fast model',
    contextLength: 65536,
    capabilities: ['coding', 'reasoning', 'chat'],
    inputCreditsPer1m: 100,
    outputCreditsPer1m: 300,
    status: 'active',
  });
  assert.deepEqual(r.warnings, []);
  assert.equal('poolId' in r.values, false);
  assert.equal('poolWeight' in r.values, false);
  assert.equal('poolMaxShareBps' in r.values, false);
  assert.equal('imageTokenAllowance' in r.values, false);
});

test('parseModelForm: blank description becomes null and upstream costs parse when present', () => {
  const r = parseModelForm(
    form({
      ...ok,
      description: '   ',
      status: 'deprecated',
      providerCostInputPer1m: '',
      providerCostOutputPer1m: '0',
    }),
  );
  assert.ok('values' in r);
  assert.equal(r.values.description, null);
  assert.equal(r.values.status, 'deprecated');
  assert.equal(r.values.providerCostInputPer1m, null);
  assert.equal(r.values.providerCostOutputPer1m, 0);
});

test('parseModelForm: parses cached input price and upstream cached cost; blank becomes null', () => {
  const r = parseModelForm(
    form({
      ...ok,
      cachedInputCreditsPer1m: '50',
      providerCostCachedInputPer1m: '25',
    }),
  );
  assert.ok('values' in r);
  assert.equal(r.values.cachedInputCreditsPer1m, 50);
  assert.equal(r.values.providerCostCachedInputPer1m, 25);
  const blank = parseModelForm(
    form({
      ...ok,
      cachedInputCreditsPer1m: ' ',
      providerCostCachedInputPer1m: '',
    }),
  );
  assert.ok('values' in blank);
  assert.equal(blank.values.cachedInputCreditsPer1m, null);
  assert.equal(blank.values.providerCostCachedInputPer1m, null);
  const absent = parseModelForm(form(ok));
  assert.ok('values' in absent);
  assert.equal('cachedInputCreditsPer1m' in absent.values, false);
  assert.equal('providerCostCachedInputPer1m' in absent.values, false);
});

test('parseModelForm: rejects invalid providerId, empty strings, decimals, out-of-range context, and invalid status', () => {
  const badCases: Record<string, string>[] = [
    { providerId: '' },
    { providerId: 'not-a-uuid' },
    { publicModelId: '   ' },
    { publicModelId: 'x'.repeat(201) },
    { providerModelId: '' },
    { displayName: '   ' },
    { description: 'x'.repeat(1001) },
    { contextLength: '' },
    { contextLength: '512' },
    { contextLength: '65536.5' },
    { contextLength: '2147483648' },
    { contextLength: 'abc' },
    { inputCreditsPer1m: '0' },
    { inputCreditsPer1m: '10.5' },
    { outputCreditsPer1m: '-1' },
    { outputCreditsPer1m: 'abc' },
    { status: 'deleted' },
    { providerCostInputPer1m: '-5' },
    { providerCostInputPer1m: '12.3' },
    { providerCostOutputPer1m: 'nope' },
    { cachedInputCreditsPer1m: '0' },
    { cachedInputCreditsPer1m: '1.5' },
    { cachedInputCreditsPer1m: 'abc' },
    { providerCostCachedInputPer1m: '-1' },
    { providerCostCachedInputPer1m: '1.5' },
    { providerCostCachedInputPer1m: 'nope' },
    { poolId: 'not-a-uuid' },
    { poolWeight: '-1' },
    { poolWeight: '1.5' },
    { poolWeight: '2147483648' },
    { poolMaxShareBps: '-1' },
    { poolMaxShareBps: '101' },
    { poolMaxShareBps: '1.234' },
    { imageTokenAllowance: '-1' },
    { imageTokenAllowance: '1.5' },
    { imageTokenAllowance: '2147483648' },
  ];
  for (const bad of badCases) {
    const res = parseModelForm(form({ ...ok, ...bad }));
    assert.ok('error' in res, `expected error for ${JSON.stringify(bad)}`);
  }
});

test('parseModelForm: returns Indonesian error messages when en=false', () => {
  const res = parseModelForm(form({ ...ok, providerId: 'bad' }), false);
  assert.ok('error' in res);
  assert.match(res.error, /\(kode: invalid_provider\)$/);
  const poolRes = parseModelForm(form({ ...ok, poolId: 'bad' }), false);
  assert.ok('error' in poolRes);
  assert.match(poolRes.error, /Tanpa pool/);
});

test('parseModelForm: assigns a pool without changing the typed model prices; parses pool knobs', () => {
  const r = parseModelForm(
    form({
      ...ok,
      poolId: VALID_POOL_ID,
      poolWeight: '0',
      poolMaxShareBps: '12.5',
      imageTokenAllowance: '1500',
    }),
  );
  assert.ok('values' in r);
  assert.equal(r.values.poolId, VALID_POOL_ID);
  assert.equal(r.values.poolWeight, 0);
  assert.equal(r.values.poolMaxShareBps, 1250);
  assert.equal(r.values.imageTokenAllowance, 1500);
  assert.equal(r.values.inputCreditsPer1m, 100);
  assert.equal(r.values.outputCreditsPer1m, 300);
});

test('parseModelForm: absent pool fields are omitted so partial updates do not reset them', () => {
  const r = parseModelForm(form({ ...ok, poolId: '', imageTokenAllowance: '' }));
  assert.ok('values' in r);
  assert.equal(r.values.poolId, null);
  assert.equal(r.values.imageTokenAllowance, null);
  assert.equal('poolWeight' in r.values, false);
  assert.equal('poolMaxShareBps' in r.values, false);
});

test('parseModelForm: empty prices default to sellCreditsPer1m(cost) when upstream cost is set', () => {
  const r = parseModelForm(
    form({
      ...ok,
      inputCreditsPer1m: '',
      outputCreditsPer1m: '',
      providerCostInputPer1m: '1000000',
      providerCostOutputPer1m: '2000000',
    }),
  );
  assert.ok('values' in r);
  assert.equal(r.values.inputCreditsPer1m, 1_300_000);
  assert.equal(r.values.outputCreditsPer1m, 2_600_000);
  assert.deepEqual(r.warnings, []);
});

test('parseModelForm: sub-1x upstream cost defaults to marked-up sub-1x sell price (>= 1)', () => {
  const r = parseModelForm(
    form({
      ...ok,
      inputCreditsPer1m: '',
      outputCreditsPer1m: '',
      providerCostInputPer1m: '100000',
      providerCostOutputPer1m: '0',
    }),
  );
  assert.ok('values' in r);
  assert.equal(r.values.inputCreditsPer1m, 130_000);
  assert.equal(r.values.outputCreditsPer1m, 1);
  assert.deepEqual(r.warnings, []);
});

test('parseModelForm: empty prices stay required without upstream cost', () => {
  assert.ok('error' in parseModelForm(form({ ...ok, inputCreditsPer1m: '' })));
  assert.ok('error' in parseModelForm(form({ ...ok, outputCreditsPer1m: '' })));
});

test('parseModelForm: warns but does not refuse a typed price below upstream cost', () => {
  const r = parseModelForm(
    form({
      ...ok,
      inputCreditsPer1m: '500',
      outputCreditsPer1m: '100',
      providerCostInputPer1m: '1000',
      providerCostOutputPer1m: '1000',
    }),
  );
  assert.ok('values' in r);
  assert.equal(r.values.inputCreditsPer1m, 500);
  assert.equal(r.warnings.length, 2);
  assert.match(r.warnings[0]!, /below the upstream input cost/);
  assert.match(r.warnings[1]!, /below the upstream output cost/);
});

test('parseModelForm: refuses a publicModelId equal to a pool slug after normalizeModelId', () => {
  const direct = parseModelForm(form({ ...ok, publicModelId: 'Flash' }), true, {
    poolSlugs: ['flash'],
  });
  assert.ok('error' in direct);
  assert.match(direct.error, /pool_slug_conflict/);

  const aliased = parseModelForm(form({ ...ok, publicModelId: 'deepseek-chat' }), true, {
    poolSlugs: ['deepseek-v4'],
  });
  assert.ok('error' in aliased);
  assert.match(aliased.error, /deepseek-v4/);
});
