import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  effectivePoolEntryCost,
  effectivePoolMemberCost,
  exceedsPoolCostLimit,
  resolvePoolEntryCost,
  resolvePoolMemberCost,
} from '../src/pool-cost.ts';

test('effectivePoolEntryCost: both entry columns override, half-set is unknown, both null falls back to model', () => {
  const model = { input: 600, output: 900 };
  assert.deepEqual(effectivePoolEntryCost(model, { input: 700, output: 1200 }), { input: 700, output: 1200 });
  assert.equal(effectivePoolEntryCost(model, { input: 700, output: null }), null);
  assert.equal(effectivePoolEntryCost(model, { input: null, output: 1200 }), null);
  assert.deepEqual(effectivePoolEntryCost(model, { input: null, output: null }), model);
  assert.deepEqual(effectivePoolEntryCost(model, undefined), model);
  assert.equal(effectivePoolEntryCost({ input: null, output: 900 }, { input: null, output: null }), null);
});

test('effectivePoolMemberCost: ANY enabled entry with unknown cost makes the member unknown (worst case)', () => {
  const unknownModel = { input: null, output: null };
  assert.equal(
    effectivePoolMemberCost(unknownModel, [
      { isEnabled: true, input: 700, output: 1200 },
      { isEnabled: true, input: null, output: null },
      { isEnabled: false, input: null, output: null },
    ]),
    null,
  );
  assert.equal(
    effectivePoolMemberCost({ input: 600, output: 900 }, [
      { isEnabled: true, input: 700, output: null },
    ]),
    null,
    'half-set enabled entry is unknown even when the model has cost',
  );
  assert.deepEqual(
    effectivePoolMemberCost(unknownModel, [
      { isEnabled: true, input: 700, output: 1200 },
      { isEnabled: false, input: null, output: null },
    ]),
    { input: 700, output: 1200 },
    'disabled unknown entry is ignored',
  );
  assert.deepEqual(
    effectivePoolMemberCost({ input: 600, output: 900 }, [
      { isEnabled: true, input: 700, output: 1200 },
      { isEnabled: true, input: 800, output: 1100 },
    ]),
    { input: 800, output: 1200 },
  );
});


test('resolvePoolEntryCost: cached override follows complete input/output override, else model cached cost', () => {
  const model = { input: 600, output: 900, cachedInput: 500 };
  assert.deepEqual(resolvePoolEntryCost(model, { input: 700, output: 1200, cachedInput: 450 }), {
    input: 700,
    output: 1200,
    cachedInput: 450,
  });
  assert.deepEqual(resolvePoolEntryCost(model, { input: 700, output: 1200, cachedInput: null }), {
    input: 700,
    output: 1200,
    cachedInput: 700,
  });
  assert.deepEqual(resolvePoolEntryCost(model, { input: null, output: null, cachedInput: null }), {
    input: 600,
    output: 900,
    cachedInput: 500,
  });
  assert.deepEqual(resolvePoolEntryCost({ input: 600, output: 900, cachedInput: null }, undefined), {
    input: 600,
    output: 900,
    cachedInput: 600,
  });
});

test('resolvePoolEntryCost: entry cached override on an incomplete override is ignored only when model has all three costs', () => {
  assert.deepEqual(
    resolvePoolEntryCost(
      { input: 600, output: 900, cachedInput: 500 },
      { input: null, output: null, cachedInput: 400 },
    ),
    { input: 600, output: 900, cachedInput: 500 },
    'all three model costs present: entry cached override ignored, model cached used',
  );
  assert.equal(
    resolvePoolEntryCost(
      { input: 600, output: 900, cachedInput: null },
      { input: null, output: null, cachedInput: 400 },
    ),
    null,
    'model cached missing: candidate cached cost unknown',
  );
  assert.equal(
    resolvePoolEntryCost(
      { input: null, output: null, cachedInput: null },
      { input: null, output: null, cachedInput: 400 },
    ),
    null,
    'model costs missing: candidate unknown',
  );
  assert.equal(
    resolvePoolEntryCost(
      { input: 600, output: 900, cachedInput: 500 },
      { input: 700, output: null, cachedInput: 400 },
    ),
    null,
    'half-set input/output entry override stays unknown',
  );
});

test('resolvePoolMemberCost takes worst case including cached cost and keeps unknown on any enabled entry', () => {
  assert.deepEqual(
    resolvePoolMemberCost(
      { input: 600, output: 900, cachedInput: 400 },
      [
        { isEnabled: true, input: 700, output: 1200, cachedInput: 450 },
        { isEnabled: true, input: 800, output: 1100, cachedInput: 600 },
      ],
    ),
    { input: 800, output: 1200, cachedInput: 600 },
  );
  assert.equal(
    resolvePoolMemberCost(
      { input: 600, output: 900, cachedInput: null },
      [{ isEnabled: true, input: null, output: null, cachedInput: 400 }],
    ),
    null,
    'enabled entry cached override with incomplete model costs makes member unknown',
  );
});

test('exceedsPoolCostLimit applies floor or plain price', () => {
  assert.equal(exceedsPoolCostLimit(850, 1000, true, 1500), false);
  assert.equal(exceedsPoolCostLimit(851, 1000, true, 1500), true);
  assert.equal(exceedsPoolCostLimit(1001, 1000, false, 1500), true);
  assert.equal(exceedsPoolCostLimit(1000, 1000, false, 1500), false);
});
