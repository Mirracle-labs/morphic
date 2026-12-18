/**
 * Pooling Phase 1E: Appendix B is the single source of truth for failure
 * classification. This file pins every row of the table.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeUpstreamError, type UpstreamErrorInput } from '../../src/domain/router.js';

interface Row {
  input: UpstreamErrorInput;
  failover: boolean;
  countAsFailure: boolean;
  alert: boolean;
  httpStatus: number;
  code: string;
}

const rows: Row[] = [
  { input: 'client_abort', failover: false, countAsFailure: false, alert: false, httpStatus: 503, code: 'provider_error' },
  { input: 'timeout', failover: false, countAsFailure: false, alert: false, httpStatus: 503, code: 'provider_timeout' },
  { input: 'ttfb_timeout', failover: true, countAsFailure: true, alert: false, httpStatus: 503, code: 'provider_timeout' },
  { input: 'network', failover: true, countAsFailure: true, alert: false, httpStatus: 503, code: 'provider_error' },
  { input: 500, failover: true, countAsFailure: true, alert: false, httpStatus: 503, code: 'provider_error' },
  { input: 503, failover: true, countAsFailure: true, alert: false, httpStatus: 503, code: 'provider_error' },
  { input: 429, failover: true, countAsFailure: true, alert: false, httpStatus: 429, code: 'provider_rate_limited' },
  { input: 401, failover: true, countAsFailure: true, alert: true, httpStatus: 503, code: 'provider_auth_failed' },
  { input: 403, failover: true, countAsFailure: true, alert: true, httpStatus: 503, code: 'provider_auth_failed' },
  { input: 402, failover: true, countAsFailure: true, alert: true, httpStatus: 503, code: 'provider_auth_failed' },
  { input: 404, failover: true, countAsFailure: true, alert: true, httpStatus: 503, code: 'provider_error' },
  { input: 408, failover: true, countAsFailure: true, alert: false, httpStatus: 503, code: 'provider_timeout' },
  { input: 400, failover: false, countAsFailure: false, alert: false, httpStatus: 503, code: 'provider_error' },
  { input: 422, failover: false, countAsFailure: false, alert: false, httpStatus: 503, code: 'provider_error' },
  { input: 418, failover: false, countAsFailure: false, alert: false, httpStatus: 503, code: 'provider_error' },
  { input: 'invalid_body', failover: true, countAsFailure: true, alert: false, httpStatus: 503, code: 'provider_error' },
];

for (const row of rows) {
  test(`1E Appendix B: ${String(row.input)} => failover=${row.failover} count=${row.countAsFailure} alert=${row.alert}`, () => {
    const norm = normalizeUpstreamError(row.input);
    assert.equal(norm.failover, row.failover);
    assert.equal(norm.countAsFailure, row.countAsFailure);
    assert.equal(norm.alert, row.alert);
    assert.equal(norm.httpStatus, row.httpStatus);
    assert.equal(norm.code, row.code);
    assert.equal(norm.type, row.code === 'provider_rate_limited' ? 'rate_limit_error' : 'server_error');
  });
}

test('an out-of-credit 400/422 fails over like 402; other 4xx bodies do not', () => {
  for (const [status, body] of [
    [400, '{"error":{"message":"Insufficient balance"}}'],
    [422, '{"detail":"Quota exceeded for this account"}'],
    [403, 'insufficient_quota'],
  ] as const) {
    const norm = normalizeUpstreamError(status, body);
    assert.equal(norm.failover, true, body);
    assert.equal(norm.code, 'provider_auth_failed');
  }
  assert.equal(normalizeUpstreamError(400, '{"error":"max_tokens exceeds context length"}').failover, false);
  assert.equal(normalizeUpstreamError(500, 'insufficient balance').code, 'provider_error');
});

test('a refusal of the image input is the request\'s fault, not the provider\'s', () => {
  const refusals: Array<[number, string]> = [
    [404, '{"error":{"message":"No endpoints found that support image input","code":404}}'],
    [400, 'this model does not support image input'],
    [422, 'image_url is not supported'],
    [400, 'deepseek is not a multimodal model'],
    [400, 'Invalid content type. image_url is only supported by certain models.'],
    [400, 'At most 0 image(s) may be provided in one request.'],
  ];
  for (const [status, body] of refusals) {
    const norm = normalizeUpstreamError(status, body);
    assert.equal(norm.code, 'unsupported_capability', body);
    assert.equal(norm.httpStatus, 400);
    assert.equal(norm.type, 'invalid_request_error');
    assert.equal(norm.countAsFailure, false, 'it must never trip the circuit');
    assert.equal(norm.alert, false);
    assert.equal(norm.failover, true);
  }
});

test('a 404 that is not about the input still counts against the provider', () => {
  for (const body of ['model not found', '<html>404 <img src="image.png"></html>', 'the model does not support this image of the deployment']) {
    const norm = normalizeUpstreamError(404, body);
    assert.equal(norm.code, 'provider_error', body);
    assert.equal(norm.countAsFailure, true);
    assert.equal(norm.alert, true);
  }
});
