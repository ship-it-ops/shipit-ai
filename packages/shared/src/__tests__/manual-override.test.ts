import { describe, it, expect } from 'vitest';
import type { PropertyClaim, ResolutionStrategy } from '../index.js';
import {
  pickManualOverride,
  resolutionCandidates,
  sourceRank,
  SOURCE_PRIORITY_ORDER,
} from '../index.js';

function claim(over: Partial<PropertyClaim>): PropertyClaim {
  return {
    property_key: 'name',
    value: 'x',
    source: 'github',
    source_id: 'github://x',
    ingested_at: '2026-01-01T00:00:00.000Z',
    confidence: 0.9,
    evidence: null,
    ...over,
  };
}

/** The rule with a resolver whose connector winner is the most confident claim. */
const candidates = (claims: PropertyClaim[], strategy: ResolutionStrategy = 'HIGHEST_CONFIDENCE') =>
  resolutionCandidates(
    claims,
    strategy,
    (connectors) => [...connectors].sort((a, b) => b.confidence - a.confidence)[0],
  );

describe('pickManualOverride (shared deterministic resolver)', () => {
  it('returns null when no verified/manual claim exists', () => {
    expect(
      pickManualOverride([claim({ source: 'github' }), claim({ source: 'datadog' })]),
    ).toBeNull();
  });

  it('verified outranks manual', () => {
    const verified = claim({ source: 'verified:bob@x', value: 'V' });
    const manual = claim({
      source: 'manual:alice@x',
      value: 'M',
      ingested_at: '2026-12-01T00:00:00.000Z', // newer, but lower priority rank
    });
    expect(pickManualOverride([manual, verified])!.value).toBe('V');
    // Stable regardless of array order.
    expect(pickManualOverride([verified, manual])!.value).toBe('V');
  });

  it('ignores connector claims and picks the manual override', () => {
    const manual = claim({ source: 'manual:alice@x', value: 'M' });
    expect(pickManualOverride([claim({ source: 'github', value: 'G' }), manual])!.value).toBe('M');
  });

  it('among same-rank manual claims, freshest ingested_at wins — and is order-independent', () => {
    const older = claim({
      source: 'manual:alice@x',
      value: 'alice',
      ingested_at: '2026-01-01T00:00:00.000Z',
    });
    const newer = claim({
      source: 'manual:bob@x',
      value: 'bob',
      ingested_at: '2026-02-01T00:00:00.000Z',
    });
    expect(pickManualOverride([older, newer])!.value).toBe('bob');
    expect(pickManualOverride([newer, older])!.value).toBe('bob');
  });

  it('final tie-break is source lexicographic when rank and ingested_at are equal', () => {
    const ts = '2026-03-03T00:00:00.000Z';
    const a = claim({ source: 'manual:aaa@x', value: 'A', ingested_at: ts });
    const z = claim({ source: 'manual:zzz@x', value: 'Z', ingested_at: ts });
    // 'manual:aaa@x' < 'manual:zzz@x' lexicographically → A wins, both orders.
    expect(pickManualOverride([a, z])!.value).toBe('A');
    expect(pickManualOverride([z, a])!.value).toBe('A');
  });
});

describe('agent claims', () => {
  it('ranks an agent claim after manual and before every connector', () => {
    expect(sourceRank('manual:alice@x')).toBeLessThan(sourceRank('agent:a1'));
    for (const connector of SOURCE_PRIORITY_ORDER.filter(
      (s) => s !== 'verified' && s !== 'manual' && s !== 'agent',
    )) {
      expect(sourceRank('agent:a1')).toBeLessThan(sourceRank(connector));
    }
    expect(sourceRank('verified:bob@x')).toBeLessThan(sourceRank('agent:a1'));
  });

  it('lets a manual claim beat an agent claim, and an agent claim beat a connector', () => {
    const agent = claim({
      source: 'agent:a1',
      value: 'A',
      ingested_at: '2026-12-01T00:00:00.000Z',
    });
    const manual = claim({ source: 'manual:alice@x', value: 'M' });
    const github = claim({ source: 'github', value: 'G' });
    expect(pickManualOverride([agent, manual, github])!.value).toBe('M');
    expect(pickManualOverride([github, agent])!.value).toBe('A');
  });
});

describe('resolutionCandidates (a person’s claim always wins over an agent’s)', () => {
  const agent = claim({ source: 'agent:a1', value: 'A', ingested_at: '2026-12-01T00:00:00.000Z' });
  const github = claim({ source: 'github', value: 'G' });

  it('drops agent claims when a manual claim is present', () => {
    const manual = claim({ source: 'manual:alice@x', value: 'M' });
    expect(candidates([agent, manual, github])).toEqual([manual, github]);
  });

  it('drops agent claims when a verified claim is present', () => {
    const verified = claim({ source: 'verified:bob@x', value: 'V' });
    expect(candidates([verified, agent])).toEqual([verified]);
  });

  it('keeps a current agent claim when no person has a claim on the property', () => {
    expect(candidates([github, agent])).toEqual([agent]);
  });
});

describe('resolutionCandidates (an agent’s edit stands until the connector’s value changes)', () => {
  const agent = claim({ source: 'agent:a1', value: 'A', ingested_at: '2026-06-10T00:00:00.000Z' });

  it('lets an agent’s edit stand over older connector data', () => {
    const github = claim({ value: 'G', ingested_at: '2026-06-01T00:00:00.000Z', confidence: 0.95 });
    expect(candidates([github, agent])).toEqual([agent]);
  });

  it('lets an agent’s edit stand over a connector value re-written after it but unchanged', () => {
    const github = claim({
      value: 'G',
      ingested_at: '2026-06-20T00:00:00.000Z',
      value_since: '2026-06-01T00:00:00.000Z',
    });
    expect(candidates([github, agent])).toEqual([agent]);
  });

  it('lets connector data that changed after an agent’s edit win', () => {
    const github = claim({
      value: 'G',
      ingested_at: '2026-06-20T00:00:00.000Z',
      value_since: '2026-06-15T00:00:00.000Z',
    });
    expect(candidates([github, agent])).toEqual([github]);
  });

  it('counts a connector claim without value_since from when it was ingested', () => {
    const later = claim({ value: 'G', ingested_at: '2026-06-11T00:00:00.000Z' });
    expect(candidates([later, agent])).toEqual([later]);
    const equal = claim({ value: 'G', ingested_at: agent.ingested_at });
    expect(candidates([equal, agent])).toEqual([agent]);
  });

  it('sets aside only the agent claims older than the connector’s change', () => {
    const older = claim({
      source: 'agent:a2',
      value: 'B',
      ingested_at: '2026-06-05T00:00:00.000Z',
    });
    const github = claim({
      value: 'G',
      ingested_at: '2026-06-12T00:00:00.000Z',
      value_since: '2026-06-07T00:00:00.000Z',
    });
    expect(candidates([older, github, agent])).toEqual([agent]);
  });

  it('drops agent claims when a person’s claim exists, whatever the connector data’s age', () => {
    const manual = claim({
      source: 'manual:alice@x',
      value: 'M',
      ingested_at: '2026-01-01T00:00:00.000Z',
    });
    const github = claim({ value: 'G', ingested_at: '2026-07-01T00:00:00.000Z' });
    expect(candidates([agent, manual, github])).toEqual([manual, github]);
  });

  it('resolves as before when no agent claim exists', () => {
    const github = claim({ value: 'G' });
    const k8s = claim({ source: 'kubernetes', value: 'K' });
    expect(candidates([github, k8s])).toEqual([github, k8s]);
  });

  it('lets a current agent claim join a merged set, not replace it', () => {
    const github = claim({ value: 'G', ingested_at: '2026-06-01T00:00:00.000Z' });
    expect(candidates([github, agent], 'MERGE_SET')).toEqual([github, agent]);
  });

  it('drops an older agent claim from a merged set once the connector’s set changes', () => {
    const github = claim({
      value: 'G',
      ingested_at: '2026-06-20T00:00:00.000Z',
      value_since: '2026-06-15T00:00:00.000Z',
    });
    expect(candidates([github, agent], 'MERGE_SET')).toEqual([github]);
  });
});
