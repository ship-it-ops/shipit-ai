import { createCipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { describe, it, expect } from 'vitest';
import { parsePlatformKey } from '../platform-key.js';
import { PLATFORM_KEY_ENV, SecretBox, SecretBoxError } from '../secret-box.js';

const KEY = randomBytes(32).toString('base64');
const box = SecretBox.fromBase64Key(KEY)!;

describe('SecretBox', () => {
  it('names the environment variable that carries the platform key', () => {
    expect(PLATFORM_KEY_ENV).toBe('SHIPIT_AGENT_PLATFORM_KEY');
  });

  it('opens what it sealed', () => {
    expect(box.open(box.seal('s3cret'))).toBe('s3cret');
  });

  it('seals the same text differently each time', () => {
    expect(box.seal('a').equals(box.seal('a'))).toBe(false);
  });

  it('starts a sealed value with key version 1', () => {
    expect(box.seal('a')[0]).toBe(1);
  });

  it.each([0, 1, 13, -1])('refuses a value changed at byte %i', (i) => {
    const sealed = box.seal('s3cret');
    sealed[i < 0 ? sealed.length - 1 : i]! ^= 0xff;
    expect(() => box.open(sealed)).toThrow(SecretBoxError);
  });

  it('cannot open a value sealed under another key', () => {
    const other = SecretBox.fromBase64Key(randomBytes(32).toString('base64'))!;
    expect(() => other.open(box.seal('s3cret'))).toThrow(SecretBoxError);
  });

  it('refuses a value too short to hold a nonce and a tag', () => {
    // One byte under version + nonce + tag.
    const short = Buffer.alloc(28);
    short[0] = 1;
    expect(() => box.open(short)).toThrow(SecretBoxError);
    expect(() => box.open(Buffer.alloc(0))).toThrow(SecretBoxError);
  });

  // The format is fixed by the spec, so build one by hand rather than trust seal().
  it('opens a value laid out as version, nonce, ciphertext, tag under the enc subkey', () => {
    const root = Buffer.from(KEY, 'base64');
    const subkey = Buffer.from(hkdfSync('sha256', root, Buffer.alloc(0), 'enc', 32));
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', subkey, nonce);
    const body = Buffer.concat([cipher.update('s3cret', 'utf8'), cipher.final()]);
    const sealed = Buffer.concat([Buffer.from([1]), nonce, body, cipher.getAuthTag()]);
    expect(box.open(sealed)).toBe('s3cret');
  });

  it('does not show its key when inspected or serialised', () => {
    const root = Buffer.from(KEY, 'base64');
    const subkey = Buffer.from(hkdfSync('sha256', root, Buffer.alloc(0), 'enc', 32));
    const shown = [JSON.stringify(box), inspect(box, { depth: Infinity, showHidden: true })];
    for (const key of [root, subkey]) {
      // Hex as a string and as inspect prints a Buffer, base64, and JSON's byte list.
      const forms = [
        key.toString('hex'),
        key.toString('hex').match(/../g)!.join(' '),
        key.toString('base64'),
        key.join(','),
      ];
      for (const text of shown) {
        for (const form of forms) expect(text).not.toContain(form);
      }
    }
    expect(box.open(box.seal('s3cret'))).toBe('s3cret');
  });

  it('accepts a key written without its padding', () => {
    const unpadded = SecretBox.fromBase64Key(KEY.replace(/=+$/, ''))!;
    expect(unpadded.open(box.seal('s3cret'))).toBe('s3cret');
  });

  it.each([
    undefined,
    '',
    'not base64!',
    randomBytes(31).toString('base64'),
    randomBytes(33).toString('base64'),
    // Buffer.from would skip the stray character and still yield 32 bytes.
    `!${KEY}`,
    `${KEY}=`,
  ])('has no box for the key %j', (key) => {
    expect(SecretBox.fromBase64Key(key)).toBeNull();
  });
});

describe('parsePlatformKey', () => {
  it('reads 32 bytes of base64, padded or not', () => {
    const bytes = Buffer.from(KEY, 'base64');
    expect(parsePlatformKey(KEY)?.equals(bytes)).toBe(true);
    expect(parsePlatformKey(KEY.replace(/=+$/, ''))?.equals(bytes)).toBe(true);
    const fb = Buffer.alloc(32, 0xfb);
    expect(parsePlatformKey(fb.toString('base64'))?.equals(fb)).toBe(true);
  });

  it.each([
    undefined,
    '',
    'not base64!',
    randomBytes(31).toString('base64'),
    randomBytes(33).toString('base64'),
    // Buffer.from would skip the stray character and still yield 32 bytes.
    `!${KEY}`,
    `${KEY}=`,
    ` ${KEY}`,
    // 0xfb bytes spell '+' and '/' in base64, '-' and '_' in the URL-safe alphabet.
    Buffer.alloc(32, 0xfb).toString('base64url'),
  ])('has no key for %j', (value) => {
    expect(parsePlatformKey(value)).toBeNull();
  });
});
