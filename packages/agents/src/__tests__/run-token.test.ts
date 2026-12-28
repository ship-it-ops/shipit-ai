import { createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { describe, it, expect } from 'vitest';
import { RUN_TOKEN_PREFIX, RunTokens } from '../run-token.js';

const KEY = randomBytes(32).toString('base64');
const tokens = RunTokens.fromBase64Key(KEY)!;
const RUN_ID = '3f2b8c1e-5a4d-4e6f-9b7a-1c2d3e4f5a6b';

describe('RunTokens', () => {
  it('mints a token that verifies to its run', () => {
    const token = tokens.mint(RUN_ID);
    expect(token.startsWith(`${RUN_TOKEN_PREFIX}${RUN_ID}.`)).toBe(true);
    expect(tokens.verify(token)).toBe(RUN_ID);
  });

  // The format is fixed by the spec, so build one by hand rather than trust mint().
  it('lays a token out as the prefix, the run id and the HMAC of the run id under the run-token subkey', () => {
    const root = Buffer.from(KEY, 'base64');
    const subkey = Buffer.from(hkdfSync('sha256', root, Buffer.alloc(0), 'run-token', 32));
    const mac = createHmac('sha256', subkey).update(RUN_ID, 'utf8').digest('base64url');
    expect(RUN_TOKEN_PREFIX).toBe('shipit_run_');
    expect(tokens.mint(RUN_ID)).toBe(`shipit_run_${RUN_ID}.${mac}`);
  });

  it('refuses a token changed anywhere', () => {
    const token = tokens.mint(RUN_ID);
    for (let i = 0; i < token.length; i++) {
      const replacement = token[i] === 'a' ? 'b' : 'a';
      const changed = `${token.slice(0, i)}${replacement}${token.slice(i + 1)}`;
      expect(tokens.verify(changed), `position ${i}`).toBeNull();
    }
    expect(tokens.verify(`${token}a`)).toBeNull();
    expect(tokens.verify(token.slice(0, -1))).toBeNull();
  });

  it('refuses a token minted for another run', () => {
    const other = tokens.mint('9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d');
    const mac = other.slice(other.lastIndexOf('.') + 1);
    expect(tokens.verify(`${RUN_TOKEN_PREFIX}${RUN_ID}.${mac}`)).toBeNull();
  });

  it('refuses a token minted under another key', () => {
    const other = RunTokens.fromBase64Key(randomBytes(32).toString('base64'))!;
    expect(tokens.verify(other.mint(RUN_ID))).toBeNull();
  });

  it('refuses anything without the prefix', () => {
    const token = tokens.mint(RUN_ID);
    const unprefixed = token.slice(RUN_TOKEN_PREFIX.length);
    for (const value of [
      '',
      unprefixed,
      `SHIPIT_RUN_${unprefixed}`,
      `run_${unprefixed}`,
      `x${token}`,
      'shipit_pat_0123456789abcdef',
    ]) {
      expect(tokens.verify(value), value).toBeNull();
    }
  });

  it('refuses a token with no run id or no mac', () => {
    const token = tokens.mint(RUN_ID);
    const mac = token.slice(token.lastIndexOf('.') + 1);
    for (const value of [
      RUN_TOKEN_PREFIX,
      `${RUN_TOKEN_PREFIX}${RUN_ID}`,
      `${RUN_TOKEN_PREFIX}${RUN_ID}.`,
      `${RUN_TOKEN_PREFIX}.${mac}`,
    ]) {
      expect(tokens.verify(value), value).toBeNull();
    }
  });

  it('accepts a key written without its padding', () => {
    const unpadded = RunTokens.fromBase64Key(KEY.replace(/=+$/, ''))!;
    expect(unpadded.verify(tokens.mint(RUN_ID))).toBe(RUN_ID);
  });

  it.each([undefined, '', 'not base64!', randomBytes(31).toString('base64'), `${KEY}=`])(
    'has no tokens for the key %j',
    (key) => {
      expect(RunTokens.fromBase64Key(key)).toBeNull();
    },
  );

  it('does not show its key when inspected or serialised', () => {
    const root = Buffer.from(KEY, 'base64');
    const subkey = Buffer.from(hkdfSync('sha256', root, Buffer.alloc(0), 'run-token', 32));
    const shown = [JSON.stringify(tokens), inspect(tokens, { depth: Infinity, showHidden: true })];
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
    expect(tokens.verify(tokens.mint(RUN_ID))).toBe(RUN_ID);
  });
});
