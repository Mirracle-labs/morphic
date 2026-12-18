import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IMAGE_NOTE_FOR_MODEL, countImages, lastMessageHasImage, stripImages } from '../../src/domain/images';

const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } };
const text = (t: string) => ({ type: 'text', text: t });

test('images become a note, and text-only content collapses to a string', () => {
  const out = stripImages({ messages: [{ role: 'user', content: [text('look'), image] }, { role: 'assistant', content: 'ok' }] });
  assert.deepEqual(out.messages, [
    { role: 'user', content: `look\n${IMAGE_NOTE_FOR_MODEL}` },
    { role: 'assistant', content: 'ok' },
  ]);
  assert.ok(!JSON.stringify(out).includes('base64'));
});

test('content without images is left alone', () => {
  const body = { messages: [{ role: 'user', content: [text('a'), text('b')] }] };
  assert.equal(stripImages(body), body);
});

test('only an image in the latest message counts as newly sent', () => {
  const sent = { role: 'user', content: [image] };
  assert.equal(lastMessageHasImage({ messages: [sent] }), true);
  assert.equal(lastMessageHasImage({ messages: [sent, { role: 'system', content: 'reminder' }] }), true);
  assert.equal(lastMessageHasImage({ messages: [sent, { role: 'assistant', content: 'x' }, { role: 'user', content: 'next' }] }), false);
  assert.equal(lastMessageHasImage({ messages: [sent, { role: 'tool', content: 'result' }] }), false, 'an agent step is not a new image');
});

test('countImages counts image parts across every message', () => {
  const body = {
    messages: [
      { role: 'user', content: [text('one'), image, { type: 'input_image', image_url: 'x' }] },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: [image] },
    ],
  };
  assert.equal(countImages(body), 3);
  assert.equal(countImages({ messages: [{ role: 'user', content: 'no image' }] }), 0);
});
