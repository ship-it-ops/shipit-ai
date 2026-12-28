import {
  createHmac,
  createSecretKey,
  hkdfSync,
  timingSafeEqual,
  type KeyObject,
} from 'node:crypto';
import { parsePlatformKey } from './platform-key.js';

/** Every run token starts with this, so the API can tell one from a personal token. */
export const RUN_TOKEN_PREFIX = 'shipit_run_';

const SEPARATOR = '.';
const KEY_BYTES = 32;

/**
 * Bearer tokens tied to one run: `shipit_run_<runId>.<mac>`, where `mac` is the
 * base64url HMAC-SHA256 of the run id under the platform key's `run-token`
 * subkey. A token says which run it is for; whether that run may still act is
 * the API's question, answered from the run's status.
 */
export class RunTokens {
  // A private field holding a KeyObject: neither util.inspect nor JSON.stringify
  // of these tokens (or of a server decorated with them) can show the key's bytes.
  readonly #key: KeyObject;

  private constructor(rootKey: Buffer) {
    // The root key is never used directly: each purpose gets its own subkey.
    this.#key = createSecretKey(
      Buffer.from(hkdfSync('sha256', rootKey, Buffer.alloc(0), 'run-token', KEY_BYTES)),
    );
  }

  /** null when the value is unset, is not base64, or is not exactly 32 bytes. */
  static fromBase64Key(key: string | undefined): RunTokens | null {
    const rootKey = parsePlatformKey(key);
    return rootKey ? new RunTokens(rootKey) : null;
  }

  mint(runId: string): string {
    return `${RUN_TOKEN_PREFIX}${runId}${SEPARATOR}${this.#mac(runId)}`;
  }

  /** The run id, or null for anything that is not a token this key minted. Constant-time. */
  verify(token: string): string | null {
    if (!token.startsWith(RUN_TOKEN_PREFIX)) return null;
    const body = token.slice(RUN_TOKEN_PREFIX.length);
    // The mac's alphabet has no '.', so the last one ends the run id.
    const dot = body.lastIndexOf(SEPARATOR);
    if (dot <= 0) return null;
    const runId = body.slice(0, dot);
    // Compared as text against the one spelling mint() writes, so a token
    // verifies only exactly as it was minted.
    const given = Buffer.from(body.slice(dot + 1), 'utf8');
    const expected = Buffer.from(this.#mac(runId), 'utf8');
    if (given.length !== expected.length) return null;
    return timingSafeEqual(given, expected) ? runId : null;
  }

  #mac(runId: string): string {
    return createHmac('sha256', this.#key).update(runId, 'utf8').digest('base64url');
  }
}
