import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.PROVIDER_ENC_KEY = 'ab'.repeat(32);
const { encrypt, encryptProviderKeys, maskProviderKey, providerKeyId, resolveProviderCredential, resolveProviderCredentials } = await import(
  '../src/provider-crypto.ts'
);

test('a provider holds a list of keys; old single-key rows read as a list of one', () => {
  assert.deepEqual(resolveProviderCredentials(encrypt('sk-only'), null), ['sk-only']);
  const blob = encryptProviderKeys([' sk-a ', '', 'sk-b', 'sk-a']);
  assert.deepEqual(resolveProviderCredentials(blob, null), ['sk-a', 'sk-b']);
  assert.equal(resolveProviderCredential(blob, null), 'sk-a');
  assert.equal(encryptProviderKeys(['', '  ']), null);
});

test('env reference is one key; nothing stored is no keys', () => {
  process.env.TEST_PROVIDER_KEY = 'sk-env';
  assert.deepEqual(resolveProviderCredentials(null, 'env:TEST_PROVIDER_KEY'), ['sk-env']);
  assert.deepEqual(resolveProviderCredentials(null, 'env:MISSING_PROVIDER_KEY'), []);
  assert.deepEqual(resolveProviderCredentials(null, null), []);
});

test('masked keys never reveal the middle', () => {
  assert.equal(maskProviderKey('sk-1234567890abcdef'), 'sk-…cdef');
  assert.equal(maskProviderKey('short-key'), '…ey');
});

test('key ids are stable, distinct and not the key', () => {
  assert.equal(providerKeyId('sk-a'), providerKeyId('sk-a'));
  assert.notEqual(providerKeyId('sk-a'), providerKeyId('sk-b'));
  assert.equal(providerKeyId('sk-a').includes('sk-a'), false);
});
