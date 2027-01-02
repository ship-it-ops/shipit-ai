import { describe, it, expect } from 'vitest';
import type { PropertyClaim } from '@shipit-ai/shared';
import { resolveClaims } from '../claims/strategies.js';

function makeClaim(overrides: Partial<PropertyClaim> = {}): PropertyClaim {
  return {
    property_key: 'tier',
    value: 1,
    source: 'github',
    source_id: 'github://org/repo',
    ingested_at: '2026-02-28T10:00:00Z',
    confidence: 0.9,
    evidence: null,
    ...overrides,
  };
}

describe('resolveClaims', () => {
  it('returns null for empty claims', () => {
    expect(resolveClaims([], 'HIGHEST_CONFIDENCE')).toBeNull();
  });

  describe('HIGHEST_CONFIDENCE', () => {
    it('picks the claim with highest confidence', () => {
      const claims = [
        makeClaim({ value: 'low', confidence: 0.5 }),
        makeClaim({ value: 'high', confidence: 0.95 }),
        makeClaim({ value: 'mid', confidence: 0.7 }),
      ];
      const result = resolveClaims(claims, 'HIGHEST_CONFIDENCE');
      expect(result!.effective_value).toBe('high');
      expect(result!.winning_claim.confidence).toBe(0.95);
    });

    it('breaks ties by most recent ingestion', () => {
      const claims = [
        makeClaim({ value: 'old', confidence: 0.9, ingested_at: '2026-02-20T10:00:00Z' }),
        makeClaim({ value: 'new', confidence: 0.9, ingested_at: '2026-02-28T10:00:00Z' }),
      ];
      const result = resolveClaims(claims, 'HIGHEST_CONFIDENCE');
      expect(result!.effective_value).toBe('new');
    });

    it('applies confidence decay', () => {
      const now = new Date('2026-04-01T00:00:00Z'); // ~4.4 weeks later
      const claims = [
        makeClaim({
          value: 'old-high',
          confidence: 0.9,
          ingested_at: '2026-02-01T10:00:00Z', // ~8.3 weeks old -> 0.9 - 0.01*8.3 = ~0.817
        }),
        makeClaim({
          value: 'recent-lower',
          confidence: 0.85,
          ingested_at: '2026-03-28T10:00:00Z', // ~0.5 weeks old -> ~0.845
        }),
      ];
      const result = resolveClaims(claims, 'HIGHEST_CONFIDENCE', 0.01, now);
      expect(result!.effective_value).toBe('recent-lower');
    });
  });

  describe('MANUAL_OVERRIDE_FIRST', () => {
    it('picks manual claim even if lower confidence', () => {
      const claims = [
        makeClaim({ value: 'auto', confidence: 0.95, source: 'github' }),
        makeClaim({ value: 'manual', confidence: 0.5, source: 'manual:admin@co.com' }),
      ];
      const result = resolveClaims(claims, 'MANUAL_OVERRIDE_FIRST');
      expect(result!.effective_value).toBe('manual');
      expect(result!.strategy).toBe('MANUAL_OVERRIDE_FIRST');
    });

    it('falls back to highest confidence when no manual claim', () => {
      const claims = [
        makeClaim({ value: 'low', confidence: 0.5 }),
        makeClaim({ value: 'high', confidence: 0.95 }),
      ];
      const result = resolveClaims(claims, 'MANUAL_OVERRIDE_FIRST');
      expect(result!.effective_value).toBe('high');
      expect(result!.strategy).toBe('MANUAL_OVERRIDE_FIRST');
    });

    it('among two manual claims, freshest wins deterministically (array-order independent)', () => {
      const older = makeClaim({
        value: 'alice',
        source: 'manual:alice@co.com',
        ingested_at: '2026-01-01T00:00:00.000Z',
      });
      const newer = makeClaim({
        value: 'bob',
        source: 'manual:bob@co.com',
        ingested_at: '2026-02-01T00:00:00.000Z',
      });
      // Same winner regardless of input order — the read path (api-server) agrees.
      expect(resolveClaims([older, newer], 'MANUAL_OVERRIDE_FIRST')!.effective_value).toBe('bob');
      expect(resolveClaims([newer, older], 'MANUAL_OVERRIDE_FIRST')!.effective_value).toBe('bob');
    });
  });

  describe('AUTHORITATIVE_ORDER', () => {
    it('uses predefined source priority: manual > backstage > github', () => {
      const claims = [
        makeClaim({ value: 'from-github', source: 'github' }),
        makeClaim({ value: 'from-backstage', source: 'backstage' }),
      ];
      const result = resolveClaims(claims, 'AUTHORITATIVE_ORDER');
      expect(result!.effective_value).toBe('from-backstage');
    });

    it('manual source wins over all', () => {
      const claims = [
        makeClaim({ value: 'from-backstage', source: 'backstage' }),
        makeClaim({ value: 'from-manual', source: 'manual:user' }),
      ];
      const result = resolveClaims(claims, 'AUTHORITATIVE_ORDER');
      expect(result!.effective_value).toBe('from-manual');
    });

    it('unknown sources sort to the end', () => {
      const claims = [
        makeClaim({ value: 'from-unknown', source: 'custom-source' }),
        makeClaim({ value: 'from-jira', source: 'jira' }),
      ];
      const result = resolveClaims(claims, 'AUTHORITATIVE_ORDER');
      expect(result!.effective_value).toBe('from-jira');
    });
  });

  describe('LATEST_TIMESTAMP', () => {
    it('picks the most recently ingested claim', () => {
      const claims = [
        makeClaim({ value: 'old', ingested_at: '2026-02-01T10:00:00Z' }),
        makeClaim({ value: 'newest', ingested_at: '2026-02-28T10:00:00Z' }),
        makeClaim({ value: 'middle', ingested_at: '2026-02-15T10:00:00Z' }),
      ];
      const result = resolveClaims(claims, 'LATEST_TIMESTAMP');
      expect(result!.effective_value).toBe('newest');
    });
  });

  describe('MERGE_SET', () => {
    it('merges scalar values into a set', () => {
      const claims = [
        makeClaim({ value: 'tag-a' }),
        makeClaim({ value: 'tag-b' }),
        makeClaim({ value: 'tag-a' }), // duplicate
      ];
      const result = resolveClaims(claims, 'MERGE_SET');
      const values = result!.effective_value as string[];
      expect(values).toHaveLength(2);
      expect(values).toContain('tag-a');
      expect(values).toContain('tag-b');
    });

    it('merges array values', () => {
      const claims = [makeClaim({ value: ['a', 'b'] }), makeClaim({ value: ['b', 'c'] })];
      const result = resolveClaims(claims, 'MERGE_SET');
      const values = result!.effective_value as string[];
      expect(values).toHaveLength(3);
      expect(values).toContain('a');
      expect(values).toContain('b');
      expect(values).toContain('c');
    });
  });

  describe('a person’s claim and an agent’s claim on the same property', () => {
    const now = new Date('2026-06-01T00:00:00Z');
    const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
    const agentAt = new Date(now.getTime() - 60 * 60 * 1000);
    const strategies = [
      'LATEST_TIMESTAMP',
      'HIGHEST_CONFIDENCE',
      'MANUAL_OVERRIDE_FIRST',
      'AUTHORITATIVE_ORDER',
    ] as const;

    for (const strategy of strategies) {
      for (const weeksOlder of [1, 10]) {
        it(`${strategy}: the person’s value wins when their claim is ${weeksOlder} week(s) older`, () => {
          const person = makeClaim({
            value: 'person',
            source: 'manual:alice@co.com',
            confidence: 0.95,
            ingested_at: new Date(agentAt.getTime() - weeksOlder * WEEK_MS).toISOString(),
          });
          const agent = makeClaim({
            value: 'agent',
            source: 'agent:a1',
            confidence: 0.9,
            ingested_at: agentAt.toISOString(),
          });
          const result = resolveClaims([person, agent], strategy, 0.01, now);
          expect(result!.effective_value).toBe('person');
          // The agent's claim is still recorded among the property's claims.
          expect(result!.all_claims).toEqual([person, agent]);
        });
      }
    }

    it('a verified claim also wins over a newer agent claim', () => {
      const verified = makeClaim({
        value: 'verified',
        source: 'verified:bob@co.com',
        confidence: 0.99,
        ingested_at: '2026-01-01T00:00:00Z',
      });
      const agent = makeClaim({
        value: 'agent',
        source: 'agent:a1',
        ingested_at: agentAt.toISOString(),
      });
      expect(resolveClaims([verified, agent], 'LATEST_TIMESTAMP', 0.01, now)!.effective_value).toBe(
        'verified',
      );
    });

    it('without a person’s claim, an agent claim still beats a lower-confidence connector', () => {
      const connector = makeClaim({
        value: 'connector',
        source: 'kubernetes',
        confidence: 0.85,
        ingested_at: agentAt.toISOString(),
      });
      const agent = makeClaim({
        value: 'agent',
        source: 'agent:a1',
        confidence: 0.9,
        ingested_at: agentAt.toISOString(),
      });
      expect(
        resolveClaims([connector, agent], 'HIGHEST_CONFIDENCE', 0.01, now)!.effective_value,
      ).toBe('agent');
    });
  });

  it('returns all_claims in result', () => {
    const claims = [makeClaim(), makeClaim({ source: 'backstage' })];
    const result = resolveClaims(claims, 'HIGHEST_CONFIDENCE');
    expect(result!.all_claims).toHaveLength(2);
  });

  describe('an agent’s edit and connector data on the same property', () => {
    const strategies = [
      'LATEST_TIMESTAMP',
      'HIGHEST_CONFIDENCE',
      'MANUAL_OVERRIDE_FIRST',
      'AUTHORITATIVE_ORDER',
    ] as const;
    const agentAt = '2026-06-10T00:00:00.000Z';
    for (const strategy of strategies) {
      it(`${strategy}: an agent’s edit wins over older connector data`, () => {
        const connector = makeClaim({
          value: 'connector',
          source: 'github',
          confidence: 0.95,
          ingested_at: '2026-06-01T00:00:00.000Z',
        });
        const agent = makeClaim({
          value: 'agent',
          source: 'agent:a1',
          confidence: 0.9,
          ingested_at: agentAt,
        });
        expect(
          resolveClaims([connector, agent], strategy, 0.01, new Date('2026-06-21T00:00:00Z'))!
            .effective_value,
        ).toBe('agent');
      });

      it(`${strategy}: newer connector data wins over an agent’s edit`, () => {
        const connector = makeClaim({
          value: 'connector',
          source: 'github',
          confidence: 0.85,
          ingested_at: '2026-06-20T00:00:00.000Z',
          value_since: '2026-06-15T00:00:00.000Z',
        });
        const agent = makeClaim({
          value: 'agent',
          source: 'agent:a1',
          confidence: 0.9,
          ingested_at: agentAt,
        });
        expect(
          resolveClaims([connector, agent], strategy, 0.01, new Date('2026-06-21T00:00:00Z'))!
            .effective_value,
        ).toBe('connector');
      });
    }
  });

  describe('an agent’s edit under LATEST_TIMESTAMP and MERGE_SET', () => {
    const agentAt = '2026-06-10T00:00:00.000Z';
    const now = new Date('2026-06-21T00:00:00Z');

    it('LATEST_TIMESTAMP: a connector value re-written after the edit but unchanged loses to the agent', () => {
      const connector = makeClaim({
        value: 'connector',
        source: 'github',
        ingested_at: '2026-06-20T00:00:00.000Z',
        value_since: '2026-06-01T00:00:00.000Z',
      });
      const agent = makeClaim({ value: 'agent', source: 'agent:a1', ingested_at: agentAt });
      expect(
        resolveClaims([connector, agent], 'LATEST_TIMESTAMP', 0.01, now)!.effective_value,
      ).toBe('agent');
    });

    it('MERGE_SET: a current agent claim joins the connector values', () => {
      const connector = makeClaim({
        value: 'connector',
        source: 'github',
        ingested_at: '2026-06-01T00:00:00.000Z',
      });
      const agent = makeClaim({ value: 'agent', source: 'agent:a1', ingested_at: agentAt });
      const result = resolveClaims([connector, agent], 'MERGE_SET', 0.01, now)!;
      expect([...(result.effective_value as string[])].sort()).toEqual(['agent', 'connector']);
    });

    it('MERGE_SET: an agent claim older than the connector’s change drops out', () => {
      const connector = makeClaim({
        value: 'connector',
        source: 'github',
        ingested_at: '2026-06-20T00:00:00.000Z',
        value_since: '2026-06-15T00:00:00.000Z',
      });
      const agent = makeClaim({ value: 'agent', source: 'agent:a1', ingested_at: agentAt });
      expect(resolveClaims([connector, agent], 'MERGE_SET', 0.01, now)!.effective_value).toEqual([
        'connector',
      ]);
    });
  });

  describe('only a change in the winning connector’s value counts against an edit', () => {
    const now = new Date('2026-06-21T00:00:00Z');
    const editAt = '2026-06-10T00:00:00.000Z';
    // `winner` beats `loser` under every strategy in the table.
    const winner = makeClaim({
      value: 'winner',
      source: 'backstage',
      confidence: 0.95,
      ingested_at: '2026-06-20T00:00:00.000Z',
      value_since: '2026-06-01T00:00:00.000Z',
    });
    const loser = makeClaim({
      value: 'loser',
      source: 'kubernetes',
      confidence: 0.7,
      ingested_at: '2026-06-18T00:00:00.000Z',
      value_since: '2026-06-01T00:00:00.000Z',
    });
    const changed = { value_since: '2026-06-15T00:00:00.000Z' };
    const agent = makeClaim({ value: 'agent', source: 'agent:a1', ingested_at: editAt });
    const person = makeClaim({
      value: 'person',
      source: 'manual:alice@co.com',
      confidence: 0.95,
      ingested_at: editAt,
    });

    for (const strategy of [
      'LATEST_TIMESTAMP',
      'HIGHEST_CONFIDENCE',
      'MANUAL_OVERRIDE_FIRST',
      'AUTHORITATIVE_ORDER',
    ] as const) {
      it(`${strategy}: an agent’s edit stands when another connector’s value changes`, () => {
        const claims = [winner, { ...loser, ...changed }, agent];
        expect(resolveClaims(claims, strategy, 0.01, now)!.effective_value).toBe('agent');
        expect(resolveClaims([...claims].reverse(), strategy, 0.01, now)!.effective_value).toBe(
          'agent',
        );
      });

      it(`${strategy}: an agent’s edit yields when the winning connector’s value changes`, () => {
        const claims = [loser, { ...winner, ...changed }, agent];
        expect(resolveClaims(claims, strategy, 0.01, now)!.effective_value).toBe('winner');
      });
    }

    it('MERGE_SET: any connector’s change counts, since every connector is in the set', () => {
      const claims = [winner, { ...loser, ...changed }, agent];
      const value = resolveClaims(claims, 'MERGE_SET', 0.01, now)!.effective_value as string[];
      expect([...value].sort()).toEqual(['loser', 'winner']);
    });

    it('LATEST_TIMESTAMP: a person’s edit stands over connector values only re-stamped after it', () => {
      expect(resolveClaims([winner, person], 'LATEST_TIMESTAMP', 0.01, now)!.effective_value).toBe(
        'person',
      );
      expect(
        resolveClaims(
          [winner, { ...loser, ...changed }, person, agent],
          'LATEST_TIMESTAMP',
          0.01,
          now,
        )!.effective_value,
      ).toBe('person');
    });

    it('LATEST_TIMESTAMP: a person’s edit still loses to a connector value that changed after it', () => {
      expect(
        resolveClaims([{ ...winner, ...changed }, person, agent], 'LATEST_TIMESTAMP', 0.01, now)!
          .effective_value,
      ).toBe('winner');
    });

    it('LATEST_TIMESTAMP: the newest of several people’s claims wins', () => {
      const older = { ...person, source: 'manual:bob@co.com', value: 'older' };
      older.ingested_at = '2026-06-05T00:00:00.000Z';
      expect(
        resolveClaims([older, winner, person], 'LATEST_TIMESTAMP', 0.01, now)!.effective_value,
      ).toBe('person');
    });

    it('LATEST_TIMESTAMP: between connectors the last one ingested still wins', () => {
      expect(
        resolveClaims([{ ...loser, ...changed }, winner], 'LATEST_TIMESTAMP', 0.01, now)!
          .effective_value,
      ).toBe('winner');
    });
  });
});
