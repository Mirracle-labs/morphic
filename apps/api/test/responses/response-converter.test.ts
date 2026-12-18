import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fromChatCompletion, mapFinishReason, mapUsage } from '../../src/responses/response-converter';
import { GatewayError } from '../../src/responses/errors';
import type { ChatCompletion, ResponsesRequest } from '../../src/responses/types';

const mockReq: ResponsesRequest = {
  model: 'm',
  input: 'Say hi',
};

test('1. Text completion conversion', () => {
  const chat: ChatCompletion = {
    id: 'c1',
    created: 1790000000,
    model: 'm',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: 'Hello!' },
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
  };

  const res = fromChatCompletion(chat, mockReq);
  assert.equal(res.status, 'completed');
  assert.ok(res.id.startsWith('resp_'));
  assert.equal(res.output.length, 1);

  const first = res.output[0];
  assert.equal(first.type, 'message');
  assert.ok(first.id.startsWith('msg_'));
  if (first.type === 'message') {
    assert.deepEqual(first.content, [{ type: 'output_text', text: 'Hello!', annotations: [] }]);
  }

  assert.deepEqual(res.usage, {
    input_tokens: 5,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 2,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 7,
  });

  // Verify output[*] has no top-level output_text field
  for (const item of res.output) {
    assert.equal('output_text' in item, false);
  }
});

test('2. Tool call conversion', () => {
  const chat: ChatCompletion = {
    id: 'c2',
    created: 1790000000,
    model: 'm',
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: { name: 'f', arguments: '{"a":1}' },
            },
          ],
        },
        finish_reason: 'tool_calls',
      },
    ],
  };

  const res = fromChatCompletion(chat, mockReq);
  assert.equal(res.status, 'completed');
  assert.equal(res.output.length, 1);

  const item = res.output[0];
  assert.equal(item.type, 'function_call');
  assert.ok(item.id.startsWith('fc_'));
  if (item.type === 'function_call') {
    assert.equal(item.call_id, 'call_1');
    assert.equal(item.name, 'f');
    assert.equal(item.arguments, '{"a":1}');
    assert.equal(item.status, 'completed');
  }
});

test('3. finish_reason: length maps to incomplete max_output_tokens', () => {
  const info = mapFinishReason('length');
  assert.equal(info.status, 'incomplete');
  assert.deepEqual(info.incomplete, { reason: 'max_output_tokens' });
});

test('4. finish_reason: content_filter maps to incomplete content_filter', () => {
  const info = mapFinishReason('content_filter');
  assert.equal(info.status, 'incomplete');
  assert.deepEqual(info.incomplete, { reason: 'content_filter' });
});

test('5. Missing choices throws GatewayError 503', () => {
  const chat: ChatCompletion = {
    id: 'c3',
    created: 1790000000,
    model: 'm',
    choices: [],
  };

  assert.throws(
    () => fromChatCompletion(chat, mockReq),
    (err: unknown) => err instanceof GatewayError && err.status === 503 && err.code === 'upstream_error',
  );
});

test('6. Missing usage results in usage: null', () => {
  assert.equal(mapUsage(null), null);
  assert.equal(mapUsage(undefined), null);

  const chat: ChatCompletion = {
    id: 'c4',
    created: 1790000000,
    model: 'm',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: 'test' },
        finish_reason: 'stop',
      },
    ],
  };

  const res = fromChatCompletion(chat, mockReq);
  assert.equal(res.usage, null);
});


test('mapUsage reports cached_tokens from chat prompt_tokens_details', () => {
  const usage = mapUsage({
    prompt_tokens: 100,
    completion_tokens: 50,
    total_tokens: 150,
    prompt_tokens_details: { cached_tokens: 80 },
  });
  assert.deepEqual(usage, {
    input_tokens: 100,
    input_tokens_details: { cached_tokens: 80 },
    output_tokens: 50,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 150,
  });
  assert.equal(
    mapUsage({
      prompt_tokens: 100,
      completion_tokens: 50,
      total_tokens: 150,
      prompt_tokens_details: { cached_tokens: -4 },
    })?.input_tokens_details.cached_tokens,
    0,
  );
  assert.equal(
    mapUsage({
      prompt_tokens: 10,
      completion_tokens: 5,
      total_tokens: 15,
      prompt_tokens_details: { cached_tokens: 99 },
    })?.input_tokens_details.cached_tokens,
    10,
    'cached tokens are clamped to prompt_tokens like billing and Anthropic usage',
  );
});


test('mapUsage copies charge_credits when present and omits it for legacy usage', () => {
  const withCharge = mapUsage({
    prompt_tokens: 100,
    completion_tokens: 50,
    total_tokens: 150,
    charge_credits: 110,
  });
  assert.equal(withCharge?.charge_credits, 110);
  const legacy = mapUsage({ prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 });
  assert.equal(legacy !== null && 'charge_credits' in legacy, false);
});
