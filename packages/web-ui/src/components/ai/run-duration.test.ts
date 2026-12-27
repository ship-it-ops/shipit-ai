import { describe, it, expect } from 'vitest';
import { runDuration } from './run-duration';

const START = '2026-12-26T10:00:00.000Z';
const after = (ms: number) => new Date(Date.parse(START) + ms).toISOString();

describe('runDuration', () => {
  it.each([
    [120, '< 1 s'],
    [999, '< 1 s'],
    [1_000, '1 s'],
    [42_000, '42 s'],
    [185_000, '3 min 5 s'],
    [7_800_000, '2 h 10 min'],
  ])('shows %i ms as %s', (ms, shown) => {
    expect(runDuration({ startedAt: START, finishedAt: after(ms) })).toBe(shown);
  });

  it('has nothing to show until the run has started and finished', () => {
    expect(runDuration({ startedAt: null, finishedAt: null })).toBeNull();
    expect(runDuration({ startedAt: START, finishedAt: null })).toBeNull();
  });
});
