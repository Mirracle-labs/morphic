import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  rejectMultiplierParams,
  requestedOutputCap,
  unifyOutputCap,
  clampOutputCap,
  setOutputCap,
  stripMultiplierParams,
} from '../../src/domain/request-guards.js';

test('rejectMultiplierParams accepts empty body', () => {
  assert.deepEqual(rejectMultiplierParams({}), { ok: true });
});

test('rejectMultiplierParams accepts n: 1 and n: null', () => {
  assert.deepEqual(rejectMultiplierParams({ n: 1 }), { ok: true });
  assert.deepEqual(rejectMultiplierParams({ n: null }), { ok: true });
});

test('rejectMultiplierParams rejects n > 1', () => {
  const res = rejectMultiplierParams({ n: 8 });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.code, 'unsupported_parameter');
  }
});

test('rejectMultiplierParams rejects best_of > 1', () => {
  const res = rejectMultiplierParams({ best_of: 2 });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.code, 'unsupported_parameter');
  }
});

test('requestedOutputCap resolves min positive cap across max_tokens and max_completion_tokens', () => {
  assert.equal(requestedOutputCap({}), null);
  assert.equal(requestedOutputCap({ max_tokens: 16 }), 16);
  assert.equal(requestedOutputCap({ max_completion_tokens: 50 }), 50);
  assert.equal(requestedOutputCap({ max_tokens: 16, max_completion_tokens: 100000 }), 16);
});

test('requestedOutputCap ignores non-positive numbers', () => {
  assert.equal(requestedOutputCap({ max_tokens: -5 }), null);
});

test('unifyOutputCap clamps mismatched max_tokens and max_completion_tokens to smaller value', () => {
  const out = unifyOutputCap({ max_tokens: 16, max_completion_tokens: 100000, model: 'm' });
  assert.equal(out.max_tokens, 16);
  assert.equal(out.max_completion_tokens, 16);
  assert.equal(out.model, 'm');
});

test('unifyOutputCap returns the exact same object reference when unchanged', () => {
  const input = { max_tokens: 16 };
  const out = unifyOutputCap(input);
  assert.equal(out, input);
});

test('stripMultiplierParams deletes n and best_of while keeping other keys', () => {
  const payload: Record<string, unknown> = { model: 'x', n: 1, best_of: 3, temperature: 0.5 };
  stripMultiplierParams(payload);
  assert.equal('n' in payload, false);
  assert.equal('best_of' in payload, false);
  assert.equal(payload.model, 'x');
  assert.equal(payload.temperature, 0.5);
});

test('clampOutputCap lowers output fields above the entry cap and leaves the rest', () => {
  const body: Record<string, unknown> = { max_tokens: 16384, max_completion_tokens: 2000 };
  clampOutputCap(body, 4096);
  assert.deepEqual(body, { max_tokens: 4096, max_completion_tokens: 2000 });
  const uncapped: Record<string, unknown> = { max_tokens: 16384 };
  clampOutputCap(uncapped, null);
  assert.equal(uncapped.max_tokens, 16384);
});

test('setOutputCap sets max_tokens when absent and clamps both fields when max_tokens is used', () => {
  const absent: Record<string, unknown> = { model: 'm' };
  setOutputCap(absent, 100);
  assert.deepEqual(absent, { model: 'm', max_tokens: 100 });

  const both: Record<string, unknown> = { max_tokens: 500, max_completion_tokens: 300 };
  setOutputCap(both, 200);
  assert.deepEqual(both, { max_tokens: 200, max_completion_tokens: 200 });
});

test('setOutputCap leaves max_completion_tokens-only requests on that field', () => {
  const onlyCompletion: Record<string, unknown> = { max_completion_tokens: 500 };
  setOutputCap(onlyCompletion, 200);
  assert.deepEqual(onlyCompletion, { max_completion_tokens: 200 });
  assert.equal('max_tokens' in onlyCompletion, false);

  const underCompletion: Record<string, unknown> = { max_completion_tokens: 50 };
  setOutputCap(underCompletion, 200);
  assert.deepEqual(underCompletion, { max_completion_tokens: 50 });
});

test('setOutputCap replaces invalid values (0, negative, string, null) with the cap', () => {
  for (const bad of [0, -5, 'abc', null]) {
    const maxTokensOnly: Record<string, unknown> = { max_tokens: bad };
    setOutputCap(maxTokensOnly, 100);
    assert.deepEqual(maxTokensOnly, { max_tokens: 100 }, `max_tokens ${String(bad)}`);

    const completionOnly: Record<string, unknown> = { max_completion_tokens: bad };
    setOutputCap(completionOnly, 100);
    assert.deepEqual(completionOnly, { max_completion_tokens: 100 }, `max_completion_tokens ${String(bad)}`);
    assert.equal('max_tokens' in completionOnly, false, 'client field choice is kept');
  }
});

test('setOutputCap handles both fields with invalid values and neither field', () => {
  const invalidTokensValidCompletion: Record<string, unknown> = { max_tokens: 0, max_completion_tokens: 500 };
  setOutputCap(invalidTokensValidCompletion, 100);
  assert.deepEqual(invalidTokensValidCompletion, { max_tokens: 100, max_completion_tokens: 100 });

  const validTokensInvalidCompletion: Record<string, unknown> = { max_tokens: 500, max_completion_tokens: null };
  setOutputCap(validTokensInvalidCompletion, 100);
  assert.deepEqual(validTokensInvalidCompletion, { max_tokens: 100, max_completion_tokens: 100 });

  const neither: Record<string, unknown> = {};
  setOutputCap(neither, 100);
  assert.deepEqual(neither, { max_tokens: 100 });
});
