import { randomBytes, toBase64Url } from './crypto';

/**
 * AES-GCM encryption of Trakt tokens and PKCE verifiers at rest (spec FR-60,
 * architecture §4). The AES key is derived with HKDF-SHA-256 from the
 * `TOKEN_ENCRYPTION_KEY` secret, so any random string of 32+ characters
 * works as the secret. Each value gets a fresh 96-bit IV, and is bound to
 * its owner and purpose as additional data (e.g. `<userId>:trakt:access`):
 * a ciphertext copied into another User's row, or into another column,
 * does not decrypt.
 *
 * Stored form: `v1.<base64url(iv || ciphertext+tag)>`.
 */

export const MIN_KEY_LENGTH = 32;
const VERSION = 'v1';
const IV_BYTES = 12;
const encoder = new TextEncoder();

export class TokenDecryptError extends Error {
  constructor() {
    super('stored token could not be decrypted');
    this.name = 'TokenDecryptError';
  }
}

/** True when the secret is set and long enough to use. */
export function tokenKeyUsable(secret: string | undefined): secret is string {
  return typeof secret === 'string' && secret.trim().length >= MIN_KEY_LENGTH;
}

const keys = new Map<string, Promise<CryptoKey>>();

/** The AES-256-GCM key for a secret, derived once per isolate. */
function aesKey(secret: string): Promise<CryptoKey> {
  const trimmed = secret.trim();
  let key = keys.get(trimmed);
  if (!key) {
    key = (async () => {
      const material = await crypto.subtle.importKey(
        'raw',
        encoder.encode(trimmed),
        'HKDF',
        false,
        ['deriveKey'],
      );
      return crypto.subtle.deriveKey(
        {
          name: 'HKDF',
          hash: 'SHA-256',
          salt: new Uint8Array(0),
          info: encoder.encode('tet-token-encryption-v1'),
        },
        material,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt'],
      );
    })();
    keys.set(trimmed, key);
  }
  return key;
}

export async function encryptToken(
  secret: string,
  plaintext: string,
  additionalData: string,
): Promise<string> {
  const iv = randomBytes(IV_BYTES);
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(additionalData) },
    await aesKey(secret),
    encoder.encode(plaintext),
  );
  const out = new Uint8Array(IV_BYTES + sealed.byteLength);
  out.set(iv, 0);
  out.set(new Uint8Array(sealed), IV_BYTES);
  return `${VERSION}.${toBase64Url(out)}`;
}

/** Throws TokenDecryptError for a wrong key, owner, purpose or a damaged value. */
export async function decryptToken(
  secret: string,
  stored: string,
  additionalData: string,
): Promise<string> {
  const [version, body] = stored.split('.');
  if (version !== VERSION || !body) throw new TokenDecryptError();
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = fromBase64Url(body);
  } catch {
    throw new TokenDecryptError();
  }
  if (bytes.length <= IV_BYTES) throw new TokenDecryptError();
  try {
    const plain = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: bytes.slice(0, IV_BYTES),
        additionalData: encoder.encode(additionalData),
      },
      await aesKey(secret),
      bytes.slice(IV_BYTES),
    );
    return new TextDecoder().decode(plain);
  } catch {
    throw new TokenDecryptError();
  }
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}
