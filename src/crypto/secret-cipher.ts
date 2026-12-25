/**
 * The configured keys, and the two operations on them that the API, the worker
 * and `secrets:encrypt` need. The format itself is in secret-box.ts.
 */
import {
  decrypt,
  encrypt,
  isEncrypted,
  parseEncryptionKey,
  SecretDecryptionError,
} from './secret-box.js';

export class SecretCipher {
  private readonly current: Buffer;
  /** For decrypting: the current key, then the previous one if there is one. */
  private readonly keys: Buffer[];

  /** Both keys as base64, as in the environment. A blank previous key: none. */
  constructor(key: string, previousKey?: string) {
    this.current = toKey(key);
    this.keys = previousKey
      ? [this.current, toKey(previousKey)]
      : [this.current];
  }

  encrypt(plaintext: string, applicationId: string): string {
    return encrypt(plaintext, this.current, applicationId);
  }

  decrypt(value: string, applicationId: string): string {
    return decrypt(value, this.keys, applicationId);
  }

  /** False for a plain value and for one that needs the previous key. */
  usesCurrentKey(value: string, applicationId: string): boolean {
    if (!isEncrypted(value)) return false;
    try {
      decrypt(value, [this.current], applicationId);
      return true;
    } catch (error) {
      if (error instanceof SecretDecryptionError) return false;
      throw error;
    }
  }
}

/** The settings are validated at boot (env.validation.ts); this is the backstop. */
function toKey(text: string): Buffer {
  const key = parseEncryptionKey(text);
  if (!key)
    throw new Error('An encryption key must be 32 random bytes in base64');
  return key;
}
