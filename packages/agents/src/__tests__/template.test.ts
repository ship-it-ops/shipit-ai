import { describe, expect, it } from 'vitest';
import { renderTemplate } from '../template.js';

describe('renderTemplate', () => {
  it('returns the value itself for a template that is one placeholder', () => {
    expect(renderTemplate('{{ body.pr }}', { body: { pr: { n: 7 } } })).toEqual({
      value: { n: 7 },
      usedPlaceholder: true,
    });
  });

  it('interpolates text around placeholders', () => {
    expect(
      renderTemplate('PR {{body.n}} by {{ body.user.login }}', {
        body: { n: 7, user: { login: 'ana' } },
      }).value,
    ).toBe('PR 7 by ana');
  });

  it('writes a value that is not text as JSON', () => {
    expect(
      renderTemplate('{{ a }} {{ b }} {{ c }}', { a: { n: 1 }, b: false, c: null }).value,
    ).toBe('{"n":1} false null');
  });

  it('renders a missing path as nothing', () => {
    expect(renderTemplate('a {{ body.none }} b', { body: {} }).value).toBe('a  b');
    expect(renderTemplate('{{ body.none }}', { body: {} }).value).toBeNull();
  });

  it('reports a template with no placeholder', () => {
    expect(renderTemplate('List services without an owner.', {})).toEqual({
      value: 'List services without an owner.',
      usedPlaceholder: false,
    });
  });

  it('reads array indexes and does not read the prototype', () => {
    const state = { items: [{ id: 'a1' }] };
    expect(renderTemplate('{{ items.0.id }}', state).value).toBe('a1');
    expect(renderTemplate('{{ __proto__.x }}', state).value).toBeNull();
    expect(renderTemplate('{{ constructor }}', state).value).toBeNull();
    expect(renderTemplate('{{ items.length }}', state).value).toBeNull();
  });

  it('stops rendering once the text passes maxLength', () => {
    let reads = 0;
    const state = {
      get body() {
        reads += 1;
        return 'x'.repeat(1_000);
      },
    };
    const result = renderTemplate('{{ body }}'.repeat(1_000), state, { maxLength: 5_000 });
    expect(result).toEqual({ value: 'x'.repeat(6_000), usedPlaceholder: true, overLimit: true });
    expect(reads).toBe(6);
  });

  it('counts the text around placeholders against maxLength', () => {
    expect(renderTemplate('{{ a }}tail', { a: 'x' }, { maxLength: 3 }).overLimit).toBe(true);
    expect(renderTemplate('plain text', {}, { maxLength: 3 }).overLimit).toBe(true);
  });

  it('does not report overLimit when the text fits', () => {
    expect(renderTemplate('a {{ b }}', { b: 'cd' }, { maxLength: 4 })).toStrictEqual({
      value: 'a cd',
      usedPlaceholder: true,
    });
  });
});
