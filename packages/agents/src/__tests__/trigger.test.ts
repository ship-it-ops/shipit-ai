import { describe, expect, it } from 'vitest';
import { MAX_INPUT_TEMPLATE, defaultWritePolicy, parseTriggerDraft } from '../trigger.js';

const AGENT_ID = '3f2b8c1a-9d4e-4f6a-8b2c-1e5d7a9c0b31';

const issuePaths = (input: unknown): string[] => {
  const result = parseTriggerDraft(input);
  return result.ok ? [] : result.issues.map((issue) => issue.path);
};

describe('parseTriggerDraft', () => {
  it.each([
    [
      { kind: 'schedule', config: { cron: '0 9 * * 1' } },
      {
        config: { cron: '0 9 * * 1', timezone: 'UTC' },
        writePolicy: 'as_granted',
        enabled: true,
        inputTemplate: null,
      },
    ],
    [{ kind: 'webhook', config: {} }, { writePolicy: 'always_ask' }],
    [
      { kind: 'run_completed', config: { sourceId: AGENT_ID } },
      { config: { sourceKind: 'agent', sourceId: AGENT_ID, on: 'succeeded' } },
    ],
  ])('accepts %j', (input, expected) => {
    const result = parseTriggerDraft(input);
    expect(result.ok && result.trigger).toMatchObject(expected);
  });

  it('keeps what the caller chose over the defaults', () => {
    const input = {
      kind: 'schedule',
      config: { cron: '30 6 * * *', timezone: 'Europe/Berlin' },
      inputTemplate: 'List services without an owner.',
      writePolicy: 'always_ask',
      enabled: false,
    };
    expect(parseTriggerDraft(input)).toEqual({ ok: true, trigger: input });
  });

  it.each([
    ['61 * * * *', 'config.cron'],
    ['* * * * * *', 'config.cron'], // six fields: seconds are not offered
    ['every monday', 'config.cron'],
    ['0 0 31 2,4 *', 'config.cron'], // parses, but no date ever matches
  ])('rejects a cron BullMQ cannot run: %s', (cron, path) => {
    const result = parseTriggerDraft({ kind: 'schedule', config: { cron } });
    expect(!result.ok && result.issues[0]!.path).toBe(path);
  });

  it('accepts a cron that only fires in leap years', () => {
    expect(parseTriggerDraft({ kind: 'schedule', config: { cron: '0 0 29 2 *' } }).ok).toBe(true);
  });

  it('rejects an unknown time zone', () => {
    const config = { cron: '0 9 * * 1', timezone: 'Mars/Olympus_Mons' };
    expect(issuePaths({ kind: 'schedule', config })).toEqual(['config.timezone']);
  });

  it('rejects a kind this build does not offer', () => {
    expect(issuePaths({ kind: 'event', config: {} })).toEqual(['kind']);
  });

  it('rejects an unknown key', () => {
    expect(issuePaths({ kind: 'webhook', config: { extra: 1 } })).toEqual(['config.extra']);
    expect(issuePaths({ kind: 'webhook', config: {}, extra: 1 })).toEqual(['extra']);
    expect(issuePaths({ kind: 'schedule', config: { cron: '0 9 * * 1', extra: 1 } })).toEqual([
      'config.extra',
    ]);
    expect(issuePaths({ kind: 'run_completed', config: { sourceId: AGENT_ID, extra: 1 } })).toEqual(
      ['config.extra'],
    );
  });

  it('rejects a blank template', () => {
    for (const inputTemplate of ['', '  \n\t ']) {
      expect(issuePaths({ kind: 'webhook', config: {}, inputTemplate })).toEqual(['inputTemplate']);
    }
    expect(parseTriggerDraft({ kind: 'webhook', config: {}, inputTemplate: null }).ok).toBe(true);
  });

  it('rejects a template over 20,000 characters', () => {
    const draft = (length: number) => ({
      kind: 'webhook',
      config: {},
      inputTemplate: 'a'.repeat(length),
    });
    expect(MAX_INPUT_TEMPLATE).toBe(20_000);
    expect(parseTriggerDraft(draft(MAX_INPUT_TEMPLATE)).ok).toBe(true);
    expect(issuePaths(draft(MAX_INPUT_TEMPLATE + 1))).toEqual(['inputTemplate']);
  });
});

describe('defaultWritePolicy', () => {
  it('asks only for input from outside', () => {
    expect(defaultWritePolicy('webhook')).toBe('always_ask');
    expect(defaultWritePolicy('schedule')).toBe('as_granted');
    expect(defaultWritePolicy('run_completed')).toBe('as_granted');
  });
});
