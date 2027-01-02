import { describe, it, expect, beforeEach } from 'vitest';
import type { PropertyClaim } from '@shipit-ai/shared';
import { getSourceReliability } from '@shipit-ai/shared';
import {
  ManualEditService,
  ManualEditValidationError,
  ManualEditNotFoundError,
} from '../../services/manual-edit-service.js';
import { ClaimService, pickByStrategy } from '../../services/claim-service.js';

const MANUAL_RELIABILITY = getSourceReliability('manual').reliability;

// In-memory Neo4j stand-in understanding the handful of queries the manual-edit /
// claim services issue: the locked read (`SET n._claims_rev ... LIMIT 1`), the
// `_claims` write, the GraphEditEvent CREATE, and the plain entity read.
interface FakeNode {
  properties: Record<string, unknown>;
  labels: string[];
}
class FakeNeo4j {
  nodes = new Map<string, FakeNode>();
  events: Record<string, unknown>[] = [];

  seed(id: string, label: string, claims: PropertyClaim[], extra: Record<string, unknown> = {}) {
    this.nodes.set(id, {
      properties: { id, name: id.split('/').pop(), _claims: claims, ...extra },
      labels: [label],
    });
  }

  async runQuery(cypher: string, params: Record<string, unknown> = {}) {
    if (cypher.includes('CREATE (e:GraphEditEvent')) {
      this.events.push({ ...params });
      return [];
    }
    // Read-back of the current _claims_rev (does NOT bump). Matched before the
    // generic locked-read below since both contain `LIMIT 1`.
    if (cypher.includes('n._claims_rev AS rev')) {
      const node = this.nodes.get(params.id as string);
      if (!node) return [];
      const rev = Number(node.properties._claims_rev) || 0;
      return [{ get: (k: string) => (k === 'rev' ? rev : undefined) }];
    }
    // Locked read bumps _claims_rev; matched before the `SET n._claims` write.
    if (cypher.includes('LIMIT 1')) {
      const node = this.nodes.get(params.id as string);
      if (!node) return [];
      node.properties._claims_rev = (Number(node.properties._claims_rev) || 0) + 1;
      return [record(node)];
    }
    if (cypher.includes('SET n._claims')) {
      const node = this.nodes.get(params.id as string);
      if (node) node.properties._claims = params.claims;
      return [];
    }
    return [];
  }

  async runInWriteTransaction<T>(
    work: (tx: {
      run: (c: string, p?: Record<string, unknown>) => Promise<{ records: unknown[] }>;
    }) => Promise<T>,
  ): Promise<T> {
    return work({
      run: async (cypher: string, p: Record<string, unknown> = {}) => ({
        records: await this.runQuery(cypher, p),
      }),
    });
  }
}
function record(node: FakeNode) {
  return {
    get: (k: string) => (k === 'labels' ? node.labels : k === 'n' ? node : undefined),
  };
}
const schemaStub = { getSchema: () => null };

function claim(over: Partial<PropertyClaim>): PropertyClaim {
  return {
    property_key: 'name',
    value: 'api',
    source: 'github',
    source_id: 'github://org/api',
    ingested_at: new Date().toISOString(),
    confidence: 0.9,
    evidence: null,
    ...over,
  };
}

describe('ManualEditService', () => {
  let fake: FakeNeo4j;
  let service: ManualEditService;
  let claims: ClaimService;
  const ID = 'shipit://repository/default/org/api';

  beforeEach(() => {
    fake = new FakeNeo4j();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    claims = new ClaimService(fake as any, schemaStub as any);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    service = new ManualEditService(fake as any, claims as any, schemaStub as any);
  });

  function storedClaims(): PropertyClaim[] {
    const raw = fake.nodes.get(ID)!.properties._claims;
    return typeof raw === 'string' ? JSON.parse(raw) : (raw as PropertyClaim[]);
  }

  it('setManualClaim creates a manual:<actor> claim with correct source/confidence/value', async () => {
    fake.seed(ID, 'Repository', [claim({})]);
    const res = await service.setManualClaim({
      entityId: ID,
      propertyKey: 'name',
      value: 'payments-api',
      actor: 'alice@x',
      source: 'manual:alice@x',
    });

    const manual = storedClaims().find((c) => c.source === 'manual:alice@x');
    expect(manual).toBeDefined();
    expect(manual!.value).toBe('payments-api');
    expect(manual!.confidence).toBe(MANUAL_RELIABILITY);
    expect(manual!.evidence).toBeNull();
    // Manual override wins the read path.
    expect(res.property.effective_value).toBe('payments-api');
    expect(res.claimsRev).toBeGreaterThan(0);
  });

  it('records evidence when supplied', async () => {
    fake.seed(ID, 'Repository', [claim({})]);
    await service.setManualClaim({
      entityId: ID,
      propertyKey: 'name',
      value: 'payments-api',
      evidence: 'renamed in JIRA-123',
      actor: 'alice@x',
      source: 'manual:alice@x',
    });
    expect(storedClaims().find((c) => c.source === 'manual:alice@x')!.evidence).toBe(
      'renamed in JIRA-123',
    );
  });

  it('a second set by the same actor REPLACES (not duplicates) the manual claim', async () => {
    fake.seed(ID, 'Repository', [claim({})]);
    await service.setManualClaim({
      entityId: ID,
      propertyKey: 'name',
      value: 'v1',
      actor: 'alice@x',
      source: 'manual:alice@x',
    });
    await service.setManualClaim({
      entityId: ID,
      propertyKey: 'name',
      value: 'v2',
      actor: 'alice@x',
      source: 'manual:alice@x',
    });

    const manuals = storedClaims().filter((c) => c.source === 'manual:alice@x');
    expect(manuals).toHaveLength(1);
    expect(manuals[0].value).toBe('v2');
  });

  it('a different actor adds a SEPARATE manual claim', async () => {
    fake.seed(ID, 'Repository', [claim({})]);
    await service.setManualClaim({
      entityId: ID,
      propertyKey: 'name',
      value: 'a',
      actor: 'alice@x',
      source: 'manual:alice@x',
    });
    await service.setManualClaim({
      entityId: ID,
      propertyKey: 'name',
      value: 'b',
      actor: 'bob@x',
      source: 'manual:bob@x',
    });
    expect(storedClaims().filter((c) => c.source.startsWith('manual:'))).toHaveLength(2);
  });

  it('rejects a non-string value with ManualEditValidationError', async () => {
    fake.seed(ID, 'Repository', [claim({})]);
    await expect(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      service.setManualClaim({
        entityId: ID,
        propertyKey: 'name',
        value: 42 as any,
        actor: 'alice@x',
        source: 'manual:alice@x',
      }),
    ).rejects.toMatchObject({ name: 'ManualEditValidationError', code: 'INVALID_VALUE_TYPE' });
    // nothing written
    expect(storedClaims().some((c) => c.source.startsWith('manual:'))).toBe(false);
  });

  it('rejects non-string (non-null) evidence with ManualEditValidationError, before any write', async () => {
    fake.seed(ID, 'Repository', [claim({})]);
    await expect(
      service.setManualClaim({
        entityId: ID,
        propertyKey: 'name',
        value: 'payments-api',
        // a client could send evidence as an object/array → would otherwise be
        // JSON-serialized into the stored claim, violating the string|null contract.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        evidence: { url: 'http://x' } as any,
        actor: 'alice@x',
        source: 'manual:alice@x',
      }),
    ).rejects.toMatchObject({ name: 'ManualEditValidationError', code: 'INVALID_VALUE_TYPE' });
    // nothing written
    expect(storedClaims().some((c) => c.source.startsWith('manual:'))).toBe(false);
  });

  it('accepts null evidence (the contract permits string | null)', async () => {
    fake.seed(ID, 'Repository', [claim({})]);
    await service.setManualClaim({
      entityId: ID,
      propertyKey: 'name',
      value: 'payments-api',
      evidence: null,
      actor: 'alice@x',
      source: 'manual:alice@x',
    });
    expect(storedClaims().find((c) => c.source === 'manual:alice@x')!.evidence).toBeNull();
  });

  it('throws ManualEditNotFoundError when the node is missing', async () => {
    await expect(
      service.setManualClaim({
        entityId: 'shipit://nope',
        propertyKey: 'name',
        value: 'x',
        actor: 'alice@x',
        source: 'manual:alice@x',
      }),
    ).rejects.toMatchObject({ name: 'ManualEditNotFoundError', code: 'ENTITY_NOT_FOUND' });
  });

  it('prior_value in the audit equals the read-path-resolved value before the edit', async () => {
    // github 'api' is the only claim → prior effective value is 'api'.
    fake.seed(ID, 'Repository', [claim({})]);
    await service.setManualClaim({
      entityId: ID,
      propertyKey: 'name',
      value: 'payments-api',
      actor: 'alice@x',
      source: 'manual:alice@x',
    });
    const ev = fake.events.find((e) => e.kind === 'manual_set')!;
    expect(ev).toBeDefined();
    expect(ev.priorValue).toBe(JSON.stringify('api'));
    expect(ev.newValue).toBe(JSON.stringify('payments-api'));
    expect(ev.actor).toBe('alice@x');
    expect(ev.propertyKey).toBe('name');
  });

  it('revertManualClaim removes the actor own claim and falls back to next-ranked', async () => {
    fake.seed(ID, 'Repository', [claim({})]); // github 'api'
    await service.setManualClaim({
      entityId: ID,
      propertyKey: 'name',
      value: 'override',
      actor: 'alice@x',
      source: 'manual:alice@x',
    });
    expect(
      (
        await service.revertManualClaim({
          entityId: ID,
          propertyKey: 'name',
          actor: 'alice@x',
          source: 'manual:alice@x',
        })
      ).property.effective_value,
    ).toBe('api');
    expect(storedClaims().some((c) => c.source === 'manual:alice@x')).toBe(false);
    expect(fake.events.some((e) => e.kind === 'manual_revert')).toBe(true);
  });

  it('writes an agent’s claim under its own source and records its run in the audit', async () => {
    fake.seed(ID, 'Repository', [claim({ ingested_at: '2026-01-01T00:00:00.000Z' })]);
    const res = await service.setManualClaim({
      entityId: ID,
      propertyKey: 'name',
      value: 'agent-name',
      actor: 'agent:a1',
      source: 'agent:a1',
      runId: 'run-7',
    });
    const agentClaim = storedClaims().find((c) => c.source === 'agent:a1');
    expect(agentClaim).toBeDefined();
    expect(agentClaim!.value).toBe('agent-name');
    expect(storedClaims().some((c) => c.source.startsWith('manual:'))).toBe(false);
    expect(res.property.effective_value).toBe('agent-name');
    // An agent's claim is stored at the agent source's own confidence, below a person's.
    expect(agentClaim!.confidence).toBe(getSourceReliability('agent').reliability);
    expect(agentClaim!.confidence).toBeLessThan(MANUAL_RELIABILITY);
    const ev = fake.events.find((e) => e.kind === 'manual_set')!;
    expect(ev.actor).toBe('agent:a1');
    expect(ev.runId).toBe('run-7');
  });

  it('keeps a person’s older claim ahead of a newer agent claim on a highest-confidence property', async () => {
    const schema = {
      getSchema: () => ({
        node_types: {
          Repository: { properties: { name: { resolution_strategy: 'HIGHEST_CONFIDENCE' } } },
        },
      }),
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    claims = new ClaimService(fake as any, schema as any);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    service = new ManualEditService(fake as any, claims as any, schema as any);
    fake.seed(ID, 'Repository', [claim({})]);
    await service.setManualClaim({
      entityId: ID,
      propertyKey: 'name',
      value: 'person',
      actor: 'alice@x',
      source: 'manual:alice@x',
    });
    // The agent's claim must be strictly newer than the person's.
    await new Promise((r) => setTimeout(r, 5));
    const res = await service.setManualClaim({
      entityId: ID,
      propertyKey: 'name',
      value: 'agent',
      actor: 'agent:a1',
      source: 'agent:a1',
      runId: 'run-7',
    });
    expect(res.property.effective_value).toBe('person');
    expect(storedClaims().find((c) => c.source === 'manual:alice@x')!.confidence).toBe(
      MANUAL_RELIABILITY,
    );
  });

  it('reverts only the agent’s own claim', async () => {
    fake.seed(ID, 'Repository', [claim({})]);
    await service.setManualClaim({
      entityId: ID,
      propertyKey: 'name',
      value: 'person',
      actor: 'alice@x',
      source: 'manual:alice@x',
    });
    await service.setManualClaim({
      entityId: ID,
      propertyKey: 'name',
      value: 'agent',
      actor: 'agent:a1',
      source: 'agent:a1',
      runId: 'run-7',
    });
    expect(storedClaims().some((c) => c.source === 'agent:a1')).toBe(true);
    const res = await service.revertManualClaim({
      entityId: ID,
      propertyKey: 'name',
      actor: 'agent:a1',
      source: 'agent:a1',
    });
    expect(storedClaims().some((c) => c.source === 'agent:a1')).toBe(false);
    expect(storedClaims().some((c) => c.source === 'manual:alice@x')).toBe(true);
    expect(res.property.effective_value).toBe('person');
    // An agent with no claim of its own finds nothing to remove.
    await expect(
      service.revertManualClaim({
        entityId: ID,
        propertyKey: 'name',
        actor: 'agent:a2',
        source: 'agent:a2',
      }),
    ).rejects.toMatchObject({ code: 'NO_MANUAL_CLAIM' });
    expect(storedClaims().some((c) => c.source === 'manual:alice@x')).toBe(true);
  });

  it('revert with targetActor removes another actor manual claim (admin)', async () => {
    fake.seed(ID, 'Repository', [claim({})]);
    await service.setManualClaim({
      entityId: ID,
      propertyKey: 'name',
      value: 'b',
      actor: 'bob@x',
      source: 'manual:bob@x',
    });
    await service.revertManualClaim({
      entityId: ID,
      propertyKey: 'name',
      actor: 'admin@x',
      source: 'manual:admin@x',
      targetActor: 'bob@x',
    });
    expect(storedClaims().some((c) => c.source === 'manual:bob@x')).toBe(false);
  });

  it('removes an agent’s claim for an admin and records what it removed', async () => {
    const AGENT_ID = '3f2b8c1e-5a4d-4e6f-9a1b-2c3d4e5f6a7b';
    fake.seed(ID, 'Repository', [claim({})]);
    await service.setManualClaim({
      entityId: ID,
      propertyKey: 'name',
      value: 'person',
      actor: 'alice@x',
      source: 'manual:alice@x',
    });
    await service.setManualClaim({
      entityId: ID,
      propertyKey: 'name',
      value: 'agent',
      actor: `agent:${AGENT_ID}`,
      source: `agent:${AGENT_ID}`,
    });
    const res = await service.revertManualClaim({
      entityId: ID,
      propertyKey: 'name',
      actor: 'admin@x',
      source: 'manual:admin@x',
      targetAgentId: AGENT_ID,
    });
    expect(storedClaims().some((c) => c.source === `agent:${AGENT_ID}`)).toBe(false);
    // The person's claim stays and still wins.
    expect(storedClaims().some((c) => c.source === 'manual:alice@x')).toBe(true);
    expect(res.property.effective_value).toBe('person');
    const ev = fake.events.find((e) => e.kind === 'manual_revert')!;
    expect(ev.actor).toBe('admin@x');
    expect(ev.removedSource).toBe(`agent:${AGENT_ID}`);
  });

  it('records the removed source on every revert', async () => {
    fake.seed(ID, 'Repository', [claim({})]);
    await service.setManualClaim({
      entityId: ID,
      propertyKey: 'name',
      value: 'mine',
      actor: 'alice@x',
      source: 'manual:alice@x',
    });
    await service.revertManualClaim({
      entityId: ID,
      propertyKey: 'name',
      actor: 'alice@x',
      source: 'manual:alice@x',
    });
    const ev = fake.events.find((e) => e.kind === 'manual_revert')!;
    expect(ev.removedSource).toBe('manual:alice@x');
  });

  it('revert with no matching manual claim throws ManualEditNotFoundError (idempotent 204)', async () => {
    fake.seed(ID, 'Repository', [claim({})]);
    await expect(
      service.revertManualClaim({
        entityId: ID,
        propertyKey: 'name',
        actor: 'alice@x',
        source: 'manual:alice@x',
      }),
    ).rejects.toMatchObject({ name: 'ManualEditNotFoundError', code: 'NO_MANUAL_CLAIM' });
  });

  it('revert on a missing node throws ManualEditNotFoundError ENTITY_NOT_FOUND', async () => {
    await expect(
      service.revertManualClaim({
        entityId: 'shipit://nope',
        propertyKey: 'name',
        actor: 'a',
        source: 'manual:a',
      }),
    ).rejects.toMatchObject({ name: 'ManualEditNotFoundError', code: 'ENTITY_NOT_FOUND' });
  });
});

// The deterministic tie-break is enforced in the SHARED resolver (pickManualOverride);
// ManualEditService returns the read-path-resolved property, so we assert the winner is
// stable regardless of `_claims` array order for two same-rank manual claims.
describe('ManualEditService deterministic tie-break', () => {
  const ID = 'shipit://repository/default/org/api';
  let fake: FakeNeo4j;
  let claims: ClaimService;

  function withSchema(strategy: string) {
    return {
      getSchema: () => ({
        node_types: { Repository: { properties: { name: { resolution_strategy: strategy } } } },
      }),
    };
  }

  beforeEach(() => {
    fake = new FakeNeo4j();
  });

  it('two manual claims resolve to the freshest by ingested_at, independent of array order', async () => {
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

    // Order A
    fake.seed(ID, 'Repository', [older, newer]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    claims = new ClaimService(fake as any, withSchema('MANUAL_OVERRIDE_FIRST') as any);
    const a = await claims.getClaimsForEntity(ID);
    // Order B (reversed)
    fake.seed(ID, 'Repository', [newer, older]);
    const b = await claims.getClaimsForEntity(ID);

    const av = a!.properties.find((p) => p.property_key === 'name')!.effective_value;
    const bv = b!.properties.find((p) => p.property_key === 'name')!.effective_value;
    expect(av).toBe('bob'); // freshest wins
    expect(av).toBe(bv); // and it's stable across array order
  });
});

// The read path applies the same rule as core-writer's resolver: whatever a property's
// strategy and however old the person's claim, an agent's claim never becomes effective
// over a person's.
describe('pickByStrategy: a person’s claim and an agent’s claim', () => {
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
        const person = claim({
          value: 'person',
          source: 'manual:alice@x',
          confidence: MANUAL_RELIABILITY,
          ingested_at: new Date(agentAt.getTime() - weeksOlder * WEEK_MS).toISOString(),
        });
        const agent = claim({
          value: 'agent',
          source: 'agent:a1',
          confidence: getSourceReliability('agent').reliability,
          ingested_at: agentAt.toISOString(),
        });
        const res = pickByStrategy([person, agent], strategy, now);
        expect(res.effective).toBe('person');
        expect(res.winner).toBe(person);
      });
    }
  }

  it('without a person’s claim, an agent claim still beats a lower-confidence connector', () => {
    const connector = claim({
      value: 'connector',
      source: 'kubernetes',
      confidence: 0.85,
      ingested_at: agentAt.toISOString(),
    });
    const agent = claim({
      value: 'agent',
      source: 'agent:a1',
      confidence: getSourceReliability('agent').reliability,
      ingested_at: agentAt.toISOString(),
    });
    expect(pickByStrategy([connector, agent], 'HIGHEST_CONFIDENCE', now).effective).toBe('agent');
  });
});

describe('pickByStrategy: an agent’s edit and connector data', () => {
  const now = new Date('2026-06-21T00:00:00Z');
  const agentAt = '2026-06-10T00:00:00.000Z';
  const strategies = [
    'LATEST_TIMESTAMP',
    'HIGHEST_CONFIDENCE',
    'MANUAL_OVERRIDE_FIRST',
    'AUTHORITATIVE_ORDER',
  ] as const;

  for (const strategy of strategies) {
    it(`${strategy}: an agent’s edit wins over older connector data`, () => {
      const connector = claim({
        value: 'connector',
        source: 'github',
        confidence: 0.95,
        ingested_at: '2026-06-01T00:00:00.000Z',
      });
      const agent = claim({
        value: 'agent',
        source: 'agent:a1',
        confidence: getSourceReliability('agent').reliability,
        ingested_at: agentAt,
      });
      expect(pickByStrategy([connector, agent], strategy, now).effective).toBe('agent');
    });

    it(`${strategy}: newer connector data wins over an agent’s edit`, () => {
      const connector = claim({
        value: 'connector',
        source: 'github',
        confidence: 0.85,
        ingested_at: '2026-06-20T00:00:00.000Z',
        value_since: '2026-06-15T00:00:00.000Z',
      });
      const agent = claim({
        value: 'agent',
        source: 'agent:a1',
        confidence: getSourceReliability('agent').reliability,
        ingested_at: agentAt,
      });
      expect(pickByStrategy([connector, agent], strategy, now).effective).toBe('connector');
    });
  }
});

describe('pickByStrategy: an agent’s edit under LATEST_TIMESTAMP and MERGE_SET', () => {
  const now = new Date('2026-06-21T00:00:00Z');
  const agentAt = '2026-06-10T00:00:00.000Z';
  const agentClaim = () =>
    claim({
      value: 'agent',
      source: 'agent:a1',
      confidence: getSourceReliability('agent').reliability,
      ingested_at: agentAt,
    });

  it('LATEST_TIMESTAMP: a connector value re-written after the edit but unchanged loses to the agent', () => {
    const connector = claim({
      value: 'connector',
      source: 'github',
      ingested_at: '2026-06-20T00:00:00.000Z',
      value_since: '2026-06-01T00:00:00.000Z',
    });
    expect(pickByStrategy([connector, agentClaim()], 'LATEST_TIMESTAMP', now).effective).toBe(
      'agent',
    );
  });

  it('MERGE_SET: a current agent claim joins the connector values', () => {
    const connector = claim({
      value: 'connector',
      source: 'github',
      ingested_at: '2026-06-01T00:00:00.000Z',
    });
    const res = pickByStrategy([connector, agentClaim()], 'MERGE_SET', now);
    expect([...(res.effective as string[])].sort()).toEqual(['agent', 'connector']);
  });

  it('MERGE_SET: an agent claim older than the connector’s change drops out', () => {
    const connector = claim({
      value: 'connector',
      source: 'github',
      ingested_at: '2026-06-20T00:00:00.000Z',
      value_since: '2026-06-15T00:00:00.000Z',
    });
    expect(pickByStrategy([connector, agentClaim()], 'MERGE_SET', now).effective).toEqual([
      'connector',
    ]);
  });
});

describe('pickByStrategy: only a change in the winning connector’s value counts against an edit', () => {
  const connectorOrEdit = (over: Partial<PropertyClaim>): PropertyClaim => ({
    property_key: 'name',
    value: 'x',
    source: 'github',
    source_id: 'x',
    ingested_at: '2026-06-01T00:00:00.000Z',
    confidence: 0.9,
    evidence: null,
    ...over,
  });
  const now = new Date('2026-06-21T00:00:00Z');
  const editAt = '2026-06-10T00:00:00.000Z';
  // `winner` beats `loser` under every strategy in the table.
  const winner = connectorOrEdit({
    value: 'winner',
    source: 'backstage',
    confidence: 0.95,
    ingested_at: '2026-06-20T00:00:00.000Z',
    value_since: '2026-06-01T00:00:00.000Z',
  });
  const loser = connectorOrEdit({
    value: 'loser',
    source: 'kubernetes',
    confidence: 0.7,
    ingested_at: '2026-06-18T00:00:00.000Z',
    value_since: '2026-06-01T00:00:00.000Z',
  });
  const changed = { value_since: '2026-06-15T00:00:00.000Z' };
  const agent = connectorOrEdit({ value: 'agent', source: 'agent:a1', ingested_at: editAt });
  const person = connectorOrEdit({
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
      expect(pickByStrategy(claims, strategy, now).effective).toBe('agent');
      expect(pickByStrategy([...claims].reverse(), strategy, now).effective).toBe('agent');
    });

    it(`${strategy}: an agent’s edit yields when the winning connector’s value changes`, () => {
      const claims = [loser, { ...winner, ...changed }, agent];
      expect(pickByStrategy(claims, strategy, now).effective).toBe('winner');
    });
  }

  it('MERGE_SET: any connector’s change counts, since every connector is in the set', () => {
    const claims = [winner, { ...loser, ...changed }, agent];
    const value = pickByStrategy(claims, 'MERGE_SET', now).effective as string[];
    expect([...value].sort()).toEqual(['loser', 'winner']);
  });

  it('LATEST_TIMESTAMP: a person’s edit stands over connector values only re-stamped after it', () => {
    expect(pickByStrategy([winner, person], 'LATEST_TIMESTAMP', now).effective).toBe('person');
    expect(
      pickByStrategy([winner, { ...loser, ...changed }, person, agent], 'LATEST_TIMESTAMP', now)
        .effective,
    ).toBe('person');
  });

  it('LATEST_TIMESTAMP: a person’s edit still loses to a connector value that changed after it', () => {
    expect(
      pickByStrategy([{ ...winner, ...changed }, person, agent], 'LATEST_TIMESTAMP', now).effective,
    ).toBe('winner');
  });

  it('LATEST_TIMESTAMP: the newest of several people’s claims wins', () => {
    const older = { ...person, source: 'manual:bob@co.com', value: 'older' };
    older.ingested_at = '2026-06-05T00:00:00.000Z';
    expect(pickByStrategy([older, winner, person], 'LATEST_TIMESTAMP', now).effective).toBe(
      'person',
    );
  });

  it('LATEST_TIMESTAMP: between connectors the last one ingested still wins', () => {
    expect(
      pickByStrategy([{ ...loser, ...changed }, winner], 'LATEST_TIMESTAMP', now).effective,
    ).toBe('winner');
  });
});
