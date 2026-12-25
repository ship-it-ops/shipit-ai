import {
  createCipheriv,
  createDecipheriv,
  createSecretKey,
  hkdfSync,
  randomBytes,
  type KeyObject,
} from 'node:crypto';

/** The variable operations deliver the root key in. */
export const PLATFORM_KEY_ENV = 'SHIPIT_AGENT_PLATFORM_KEY';

const CIPHER = 'aes-256-gcm';
const KEY_VERSION = 1;
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = 1 + NONCE_BYTES;

export class SecretBoxError extends Error {
  override name = 'SecretBoxError';
}

/**
 * Authenticated encryption of short secrets under the platform key.
 * A sealed value is `key version ‖ nonce ‖ AES-256-GCM ciphertext ‖ tag`.
 */
export class SecretBox {
  // A private field holding a KeyObject: neither util.inspect nor JSON.stringify
  // of the box (or of a server decorated with it) can show the key's bytes.
  readonly #key: KeyObject;

  private constructor(rootKey: Buffer) {
    // The root key is never used directly: each purpose gets its own subkey.
    this.#key = createSecretKey(
      Buffer.from(hkdfSync('sha256', rootKey, Buffer.alloc(0), 'enc', KEY_BYTES)),
    );
  }

  /** null when the value is unset, is not base64, or is not exactly 32 bytes. */
  static fromBase64Key(key: string | undefined): SecretBox | null {
    if (!key) return null;
    const bytes = Buffer.from(key, 'base64');
    if (bytes.length !== KEY_BYTES) return null;
    // Buffer.from skips what it cannot decode, so only a round trip proves the input was base64.
    const canonical = bytes.toString('base64');
    // '=' only ever appears as trailing padding, so the part before it is the unpadded spelling.
    const unpadded = canonical.split('=')[0];
    if (key !== canonical && key !== unpadded) return null;
    return new SecretBox(bytes);
  }

  seal(plaintext: string): Buffer {
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv(CIPHER, this.#key, nonce, { authTagLength: TAG_BYTES });
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return Buffer.concat([Buffer.from([KEY_VERSION]), nonce, ciphertext, cipher.getAuthTag()]);
  }

  /** Throws SecretBoxError when the value was changed or was sealed under another key or version. */
  open(sealed: Buffer): string {
    if (sealed.length < HEADER_BYTES + TAG_BYTES) {
      throw new SecretBoxError('Sealed value is too short');
    }
    if (sealed[0] !== KEY_VERSION) {
      throw new SecretBoxError('Sealed value has an unknown key version');
    }
    const nonce = sealed.subarray(1, HEADER_BYTES);
    const decipher = createDecipheriv(CIPHER, this.#key, nonce, { authTagLength: TAG_BYTES });
    decipher.setAuthTag(sealed.subarray(-TAG_BYTES));
    const ciphertext = sealed.subarray(HEADER_BYTES, -TAG_BYTES);
    try {
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    } catch {
      throw new SecretBoxError('Sealed value failed authentication');
    }
  }
}
