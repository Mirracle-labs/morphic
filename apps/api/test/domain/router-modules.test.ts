/**
 * Pins the shape of the router split: the public surface of `domain/router`, and the pure candidate
 * ordering that has no other direct test. Deterministic: every random draw is injected.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as router from '../../src/domain/router';
import { orderCandidates, weightedShuffle, type RouteCandidate } from '../../src/domain/router/candidates';

function candidate(id: string, priority: number, weight: number): RouteCandidate {
  return {
    providerId: id,
    providerName: id,
    baseUrl: 'https://example.invalid/v1',
    credential: `key-${id}`,
    keyCount: 1,
    providerModelId: `model-${id}`,
    priority,
    weight,
    ttfbTimeoutMs: null,
    upstreamPricing: null,
    poolEffectivePricing: null,
    modelId: `m-${id}`,
    servedPublicModelId: `public-${id}`,
    modelContextLength: 8192,
    imageTokenAllowance: null,
    supportsTools: true,
    supportsParallelTools: true,
    supportsReasoning: false,
    reasoningEchoRequired: false,
    supportsVision: false,
    usageInStream: true,
    maxOutputTokens: null,
    apiFormat: 'openai',
  };
}

const ids = (list: RouteCandidate[]) => list.map((c) => c.providerId);
const fixed = (...values: number[]) => {
  let i = 0;
  return () => values[i++] ?? 0;
};

test('domain/router keeps its public runtime exports', () => {
  assert.deepEqual(Object.keys(router).sort(), [
    'OpenAiCompatibleAdapter',
    'UpstreamIdleTimeoutError',
    'callProvider',
    'coolDownKey',
    'createRoutePlan',
    'findSnapshotModelPricing',
    'invalidateRouterCache',
    'loadSnapshotFromDb',
    'normalizeUpstreamError',
    'resetKeyCooldownsForTests',
    'resolveActivePoolId',
    'resolveUpstreamStreamIdleTimeoutMs',
    'resolveUpstreamTtfbTimeoutMs',
    'routableModelIds',
    'routablePools',
    'routerCacheTtlMs',
    'setRouterSnapshotLoaderForTests',
  ]);
});

test('orderCandidates: lower priority number first, whatever the input order', () => {
  const out = orderCandidates([candidate('c', 3, 1), candidate('a', 1, 1), candidate('b', 2, 1)], fixed(0));
  assert.deepEqual(ids(out), ['a', 'b', 'c']);
});

test('weightedShuffle: the roll picks the entry whose weight range holds it', () => {
  const entries = [candidate('a', 1, 1), candidate('b', 1, 3)];
  assert.deepEqual(ids(weightedShuffle(entries, fixed(0))), ['a', 'b']); // roll 0 of 4 is in a's range [0,1)
  assert.deepEqual(ids(weightedShuffle(entries, fixed(0.9))), ['b', 'a']); // roll 3.6 of 4 is in b's range [1,4)
});

test('weightedShuffle: does not mutate its input and keeps every entry once', () => {
  const entries = [candidate('a', 1, 2), candidate('b', 1, 2), candidate('c', 1, 2)];
  const before = ids(entries);
  const out = weightedShuffle(entries, fixed(0.5, 0.5));
  assert.deepEqual(ids(entries), before);
  assert.deepEqual(ids(out).sort(), ['a', 'b', 'c']);
});

test('weightedShuffle: a rng that returns NaN or a value above 1 is clamped, never throws or drops entries', () => {
  const entries = [candidate('a', 1, 1), candidate('b', 1, 1)];
  assert.deepEqual(ids(weightedShuffle(entries, () => Number.NaN)), ['a', 'b']); // NaN counts as 0
  assert.deepEqual(ids(weightedShuffle(entries, () => 5)), ['b', 'a']); // clamped just under 1: last range
  assert.deepEqual(ids(weightedShuffle(entries, () => -3)), ['a', 'b']); // clamped to 0
});

test('weightedShuffle: empty and single-entry inputs', () => {
  assert.deepEqual(weightedShuffle([], fixed(0.5)), []);
  assert.deepEqual(ids(weightedShuffle([candidate('only', 1, 7)], () => assert.fail('rng must not be drawn'))), ['only']);
});

test('orderCandidates: zero and negative weights follow the positive ones in stable order', () => {
  const out = orderCandidates(
    [candidate('zero', 1, 0), candidate('pos', 1, 5), candidate('neg', 1, -1), candidate('pos2', 1, 5)],
    fixed(0, 0),
  );
  assert.deepEqual(ids(out), ['pos', 'pos2', 'zero', 'neg']);
});

test('orderCandidates: a priority group of only non-positive weights keeps input order and draws no random number', () => {
  const out = orderCandidates([candidate('x', 1, 0), candidate('y', 1, 0)], () => assert.fail('rng must not be drawn'));
  assert.deepEqual(ids(out), ['x', 'y']);
});

test('orderCandidates: groups are shuffled independently, lower priority group always first', () => {
  const out = orderCandidates(
    [candidate('p2a', 2, 1), candidate('p1a', 1, 1), candidate('p1b', 1, 3), candidate('p2b', 2, 3)],
    fixed(0.9, 0.9),
  );
  assert.deepEqual(ids(out), ['p1b', 'p1a', 'p2b', 'p2a']);
});

test('orderCandidates: empty input gives empty output', () => {
  assert.deepEqual(orderCandidates([], fixed(0.5)), []);
});
