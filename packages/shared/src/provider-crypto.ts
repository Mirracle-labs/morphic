import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const ALGO = 'aes-256-gcm';

function key(): Buffer {
  const hex = process.env.PROVIDER_ENC_KEY;
  if (!hex || hex.length !== 64 || /^0+$/.test(hex)) {
    throw new Error('PROVIDER_ENC_KEY must be 64-char (32-byte) hex, not all zeros');
  }
  return Buffer.from(hex, 'hex');
}

export function encrypt(plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGO, key(), iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv.toString('base64url'), tag.toString('base64url'), enc.toString('base64url')].join('.');
}

export function decrypt(payload: string): string {
  const [ivB, tagB, dataB] = payload.split('.');
  if (!ivB || !tagB || !dataB) throw new Error('malformed encrypted credential');
  const decipher = createDecipheriv(
    ALGO,
    key(),
    Buffer.from(ivB, 'base64url'),
  );
  decipher.setAuthTag(Buffer.from(tagB, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(dataB, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}

/**
 * A provider can hold several API keys for the same upstream. They are stored as one encrypted blob,
 * one key per line, so a single-key provider is just a list of one and old rows read unchanged.
 */
export function parseProviderKeys(plaintext: string): string[] {
  return [...new Set(plaintext.split(/\r?\n/).map((k) => k.trim()).filter(Boolean))];
}

/** Encrypt a key list for `providers.encrypted_credentials`; null when the list is empty. */
export function encryptProviderKeys(keys: string[]): string | null {
  const list = parseProviderKeys(keys.join('\n'));
  return list.length ? encrypt(list.join('\n')) : null;
}

/** Every key a provider holds: the stored list, else the env reference, else none. */
export function resolveProviderCredentials(encrypted: string | null, reference: string | null): string[] {
  if (encrypted) return parseProviderKeys(decrypt(encrypted));
  if (reference?.startsWith('env:')) {
    const value = process.env[reference.slice(4)]?.trim();
    return value ? [value] : [];
  }
  return [];
}

/** The first key, for callers that need just one (catalog fetch, health checks). */
export function resolveProviderCredential(
  encrypted: string | null,
  reference: string | null,
): string | null {
  return resolveProviderCredentials(encrypted, reference)[0] ?? null;
}

/** Stable id for one stored key (a hash prefix), so the admin can remove that exact key. */
export function providerKeyId(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

/** Enough of a key to tell it apart in the admin UI, never enough to use it. */
export function maskProviderKey(key: string): string {
  return key.length > 12 ? `${key.slice(0, 3)}…${key.slice(-4)}` : `…${key.slice(-2)}`;
}
