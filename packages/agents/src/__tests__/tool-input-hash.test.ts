import { describe, it, expect } from 'vitest';
import { hashToolInput } from '../tool-input-hash.js';

describe('hashToolInput', () => {
  it('hashes the same input the same way whatever the key order', () => {
    expect(hashToolInput({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: 'v' } })).toBe(
      hashToolInput({ a: { c: 'v', d: [1, { x: 1, y: 2 }] }, b: 1 }),
    );
  });

  it('hashes a different input differently', () => {
    const base = hashToolInput({ a: 1, list: [1, 2] });
    expect(hashToolInput({ a: 2, list: [1, 2] })).not.toBe(base);
    expect(hashToolInput({ a: 1, list: [2, 1] })).not.toBe(base);
    expect(hashToolInput({ a: 1, list: [1, 2], extra: null })).not.toBe(base);
  });

  it('is 64 hex characters', () => {
    expect(hashToolInput({ a: 1 })).toMatch(/^[0-9a-f]{64}$/);
    expect(hashToolInput(null)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('keeps every own key, whatever its name', () => {
    expect(hashToolInput(JSON.parse('{"__proto__": {"a": 1}}'))).not.toBe(hashToolInput({}));
  });
});
