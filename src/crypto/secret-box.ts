/**
 * Encryption for the values the service has to read back: endpoint signing
 * secrets and Telegram bot tokens (ADR 0011). AES-256-GCM, which keeps a value
 * secret and also detects any change to it.
 *
 * Stored form: `enc:v1:<base64(iv | tag | ciphertext)>`. A value that does not
 * start with `enc:` was written before encryption and is read as it is.
 *
 * Nothing here ever puts a value or a key into an error message.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
/** The `v1` leaves room for another format later. */
const PREFIX = 'enc:v1:';
/** 96 bits, the IV size GCM is designed for. A new random one for every value. */
const IV_BYTES = 12;
/** The full tag. Without `authTagLength` Node would also accept shorter ones. */
const TAG_BYTES = 16;
/** AES-256 takes a 32-byte key. */
const KEY_BYTES = 32;

/** A stored value that can't be turned back into the real one. */
export class SecretDecryptionError extends Error {
  override readonly name = 'SecretDecryptionError';
}

/** The key written as standard base64, or null if the text is anything else. */
export function parseEncryptionKey(text: string): Buffer | null {
  const key = Buffer.from(text, 'base64');
  // Buffer.from skips what it does not understand, so also require the text to
  // be exactly what these bytes encode to.
  return key.length === KEY_BYTES && key.toString('base64') === text
    ? key
    : null;
}

export function isEncrypted(value: string): boolean {
  return value.startsWith('enc:');
}

/**
 * `applicationId` is not stored in the result, but it is authenticated (AES-GCM
 * calls this additional data): decrypting works only with the same one. So one
 * tenant's stored value copied into another tenant's row does not decrypt.
 */
export function encrypt(
  plaintext: string,
  key: Buffer,
  applicationId: string,
): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv, {
    authTagLength: TAG_BYTES,
  });
  cipher.setAAD(Buffer.from(applicationId));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const bytes = Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
  return PREFIX + bytes.toString('base64');
}

/**
 * The real value behind a stored one. `keys` are tried in order: the current
 * key, then the previous one (during a key rotation).
 */
export function decrypt(
  value: string,
  keys: readonly Buffer[],
  applicationId: string,
): string {
  if (!isEncrypted(value)) return value;
  if (!value.startsWith(PREFIX)) {
    throw new SecretDecryptionError('Unknown encryption format');
  }
  const text = value.slice(PREFIX.length);
  const bytes = Buffer.from(text, 'base64');
  if (
    bytes.toString('base64') !== text ||
    bytes.length < IV_BYTES + TAG_BYTES
  ) {
    throw new SecretDecryptionError('Malformed encrypted value');
  }
  const iv = bytes.subarray(0, IV_BYTES);
  const tag = bytes.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
  const ciphertext = bytes.subarray(IV_BYTES + TAG_BYTES);

  for (const key of keys) {
    const decipher = createDecipheriv(ALGORITHM, key, iv, {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(Buffer.from(applicationId));
    decipher.setAuthTag(tag);
    try {
      // `final` throws unless the tag matches: a wrong key or a changed value
      // gives an error, never a wrong result.
      const plaintext = [decipher.update(ciphertext), decipher.final()];
      return Buffer.concat(plaintext).toString();
    } catch {
      // Try the next key.
    }
  }
  throw new SecretDecryptionError(
    'Cannot decrypt: wrong key, or the value was changed or belongs to another application',
  );
}
