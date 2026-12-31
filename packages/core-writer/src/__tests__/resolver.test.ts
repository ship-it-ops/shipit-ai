import { describe, it, expect } from 'vitest';
import type { PropertyClaim } from '@shipit-ai/shared';
import { ClaimResolver } from '../claims/resolver.js';

function makeClaim(overrides: Partial<PropertyClaim> = {}): PropertyClaim {
  return {
    property_key: 'name',
    value: 'test-value',
    source: 'github',
    source_id: 'github://org/repo',
    ingested_at: '2026-02-28T10:00:00Z',
    confidence: 0.9,
    evidence: null,
    ...overrides,
  };
}

describe('ClaimResolver', () => {
  it('merges incoming claims with existing claims', () => {
    const resolver = new ClaimResolver();
    const existing = [makeClaim({ property_key: 'name', value: 'old-name', source: 'backstage' })];
    const incoming = [makeClaim({ property_key: 'name', value: 'new-name', source: 'github' })];

    const { mergedClaims } = resolver.resolve(existing, incoming);
    expect(mergedClaims).toHaveLength(2);
  });

  it('replaces claim from same source+source_id+property_key', () => {
    const resolver = new ClaimResolver();
    const existing = [
      makeClaim({
        property_key: 'name',
        value: 'old-value',
        source: 'github',
        source_id: 'github://org/repo',
      }),
    ];
    const incoming = [
      makeClaim({
        property_key: 'name',
        value: 'new-value',
        source: 'github',
        source_id: 'github://org/repo',
      }),
    ];

    const { mergedClaims } = resolver.resolve(existing, incoming);
    expect(mergedClaims).toHaveLength(1);
    expect(mergedClaims[0].value).toBe('new-value');
  });

  it('resolves effective properties using default strategy', () => {
    const resolver = new ClaimResolver();
    const existing: PropertyClaim[] = [];
    const incoming = [
      makeClaim({ property_key: 'name', value: 'my-service', confidence: 0.9 }),
      makeClaim({ property_key: 'tier', value: 1, confidence: 0.8 }),
    ];

    const { effectiveProperties } = resolver.resolve(existing, incoming);
    expect(effectiveProperties['name']).toBe('my-service');
    expect(effectiveProperties['tier']).toBe(1);
  });

  it('respects strategy overrides per property', () => {
    const resolver = new ClaimResolver({
      defaultStrategy: 'HIGHEST_CONFIDENCE',
      strategyOverrides: { tier: 'MANUAL_OVERRIDE_FIRST' },
    });

    const existing: PropertyClaim[] = [];
    const incoming = [
      makeClaim({ property_key: 'tier', value: 1, confidence: 0.95, source: 'backstage' }),
      makeClaim({ property_key: 'tier', value: 2, confidence: 0.5, source: 'manual:admin@co.com' }),
    ];

    const { effectiveProperties } = resolver.resolve(existing, incoming);
    // Manual override should win for 'tier' even with lower confidence
    expect(effectiveProperties['tier']).toBe(2);
  });

  it('groups claims by property_key', () => {
    const resolver = new ClaimResolver();
    const existing: PropertyClaim[] = [];
    const incoming = [
      makeClaim({ property_key: 'name', value: 'svc-a', confidence: 0.9 }),
      makeClaim({ property_key: 'tier', value: 1, confidence: 0.8 }),
      makeClaim({ property_key: 'name', value: 'svc-b', confidence: 0.95, source: 'backstage' }),
    ];

    const { effectiveProperties } = resolver.resolve(existing, incoming);
    // svc-b has higher confidence for name
    expect(effectiveProperties['name']).toBe('svc-b');
    expect(effectiveProperties['tier']).toBe(1);
  });

  it('resolveProperty resolves a single property', () => {
    const resolver = new ClaimResolver();
    const claims = [
      makeClaim({ value: 'a', confidence: 0.5 }),
      makeClaim({ value: 'b', confidence: 0.9 }),
    ];

    const result = resolver.resolveProperty('name', claims);
    expect(result).not.toBeNull();
    expect(result!.effective_value).toBe('b');
  });
});

describe('ClaimResolver value_since', () => {
  const T0 = '2026-01-01T00:00:00.000Z';
  const T1 = '2026-02-01T00:00:00.000Z';
  const T2 = '2026-03-01T00:00:00.000Z';
  const resolver = new ClaimResolver();

  it('gives a new connector claim the time it was ingested as value_since', () => {
    const { mergedClaims } = resolver.resolve([], [makeClaim({ value: 'a', ingested_at: T2 })]);
    expect(mergedClaims[0].value_since).toBe(T2);
  });

  it('keeps when a value was first seen while a re-sync repeats it', () => {
    const existing = [makeClaim({ value: 'a', ingested_at: T1, value_since: T0 })];
    const { mergedClaims } = resolver.resolve(existing, [
      makeClaim({ value: 'a', ingested_at: T2 }),
    ]);
    expect(mergedClaims).toHaveLength(1);
    expect(mergedClaims[0].value_since).toBe(T0);
    expect(mergedClaims[0].ingested_at).toBe(T2);
  });

  it('starts value_since again when the value changes', () => {
    const existing = [makeClaim({ value: 'a', ingested_at: T1, value_since: T0 })];
    const { mergedClaims } = resolver.resolve(existing, [
      makeClaim({ value: 'b', ingested_at: T2 }),
    ]);
    expect(mergedClaims[0].value_since).toBe(T2);
  });

  it('seeds value_since from a stored claim that has none', () => {
    const existing = [makeClaim({ value: 'a', ingested_at: T1 })];
    const { mergedClaims } = resolver.resolve(existing, [
      makeClaim({ value: 'a', ingested_at: T2 }),
    ]);
    expect(mergedClaims[0].value_since).toBe(T1);
  });

  it('keeps value_since of an unchanged property when another property changes', () => {
    const existing = [
      makeClaim({ property_key: 'name', value: 'a', ingested_at: T1, value_since: T0 }),
      makeClaim({ property_key: 'tier', value: 1, ingested_at: T1, value_since: T0 }),
    ];
    const { mergedClaims } = resolver.resolve(existing, [
      makeClaim({ property_key: 'name', value: 'a', ingested_at: T2 }),
      makeClaim({ property_key: 'tier', value: 2, ingested_at: T2 }),
    ]);
    const byKey = new Map(mergedClaims.map((c) => [c.property_key, c]));
    expect(byKey.get('name')?.value_since).toBe(T0);
    expect(byKey.get('tier')?.value_since).toBe(T2);
  });

  it('compares structured values by content', () => {
    const existing = [makeClaim({ value: { x: 1, y: [2] }, ingested_at: T1, value_since: T0 })];
    const { mergedClaims } = resolver.resolve(existing, [
      makeClaim({ value: { x: 1, y: [2] }, ingested_at: T2 }),
    ]);
    expect(mergedClaims[0].value_since).toBe(T0);
  });

  it('gives a new source_id reporting a known value the time that value was first seen', () => {
    const existing = [
      makeClaim({
        source: 'kubernetes',
        source_id: 'k8s://cluster-a/environment/prod',
        value: 'other',
        ingested_at: T2,
        value_since: T1,
      }),
      makeClaim({
        source: 'backstage',
        source_id: 'backstage://component/prod',
        value: 'other',
        ingested_at: T0,
      }),
    ];
    const { mergedClaims } = resolver.resolve(existing, [
      makeClaim({
        source: 'kubernetes',
        source_id: 'k8s://cluster-b/environment/prod',
        value: 'other',
        ingested_at: '2026-04-01T00:00:00.000Z',
      }),
    ]);
    const added = mergedClaims.find((c) => c.source_id === 'k8s://cluster-b/environment/prod');
    expect(added?.value_since).toBe(T0);
  });

  it('starts value_since fresh when a new source_id reports a new value', () => {
    const existing = [
      makeClaim({
        source: 'kubernetes',
        source_id: 'k8s://cluster-a/environment/prod',
        value: 'other',
        ingested_at: T1,
        value_since: T0,
      }),
    ];
    const { mergedClaims } = resolver.resolve(existing, [
      makeClaim({
        source: 'kubernetes',
        source_id: 'k8s://cluster-b/environment/prod',
        value: 'staging',
        ingested_at: T2,
      }),
    ]);
    const added = mergedClaims.find((c) => c.source_id === 'k8s://cluster-b/environment/prod');
    expect(added?.value_since).toBe(T2);
  });

  it('ignores people’s and agents’ claims when looking for a known value', () => {
    const existing = [
      makeClaim({ source: 'manual:u1', source_id: 'u1', value: 'staging', ingested_at: T0 }),
      makeClaim({ source: 'agent:a1', source_id: 'a1', value: 'staging', ingested_at: T1 }),
    ];
    const { mergedClaims } = resolver.resolve(existing, [
      makeClaim({
        source: 'kubernetes',
        source_id: 'k8s://cluster-b/environment/prod',
        value: 'staging',
        ingested_at: T2,
      }),
    ]);
    const added = mergedClaims.find((c) => c.source === 'kubernetes');
    expect(added?.value_since).toBe(T2);
  });

  it('keeps an agent’s edit through a re-sync that repeats the connector’s value, and yields once the value changes', () => {
    const T3 = '2026-04-01T00:00:00.000Z';
    const connector = (value: string, ingested_at: string) =>
      makeClaim({ property_key: 'type', value, ingested_at, confidence: 0.95 });
    const agent = makeClaim({
      property_key: 'type',
      value: 'B',
      source: 'agent:a1',
      source_id: 'a1',
      ingested_at: T1,
      confidence: 0.5,
    });

    const resync = resolver.resolve(
      [{ ...connector('A', T0), value_since: T0 }, agent],
      [connector('A', T2)],
    );
    expect(resync.effectiveProperties['type']).toBe('B');

    const changed = resolver.resolve(resync.mergedClaims, [connector('C', T3)]);
    expect(changed.effectiveProperties['type']).toBe('C');
  });

  it('leaves people’s and agents’ claims as they are', () => {
    const manual = makeClaim({ source: 'manual:u1', source_id: 'u1', value: 'm' });
    const agent = makeClaim({ source: 'agent:a1', source_id: 'a1', value: 'g' });
    const { mergedClaims } = resolver.resolve([manual, agent], []);
    expect(mergedClaims).toEqual([manual, agent]);
    expect(mergedClaims.every((c) => !('value_since' in c))).toBe(true);
  });
});
