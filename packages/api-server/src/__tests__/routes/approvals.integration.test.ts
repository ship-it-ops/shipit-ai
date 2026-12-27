// The approvals API against a real Postgres, with a recording stand-in for the
// BullMQ queue. Approvals are opened through the store, as the runner does.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import RedisMock from 'ioredis-mock';
import type { Redis } from 'ioredis';
import type { FastifyInstance } from 'fastify';
import type { Config } from '@shipit-ai/shared';
import {
  AgentStore,
  ApprovalStore,
  RunStore,
  hashToolInput,
  type AgentDefinition,
  type ApprovalRecord,
  type RunRecord,
} from '@shipit-ai/agents';
import {
  createMigratedTestDatabase,
  DATABASE_TEST_URL,
  type TestDatabase,
} from '@shipit-ai/agents/testing';
import { createServer } from '../../server.js';
import { makeTestConfig, makeTestResolved } from '../test-config.js';
import type { AiStatus, AiStatusService } from '../../services/ai/ai-status-service.js';
import type { OidcProvider } from '../../services/auth/oidc-provider.js';
import type { TokenService } from '../../services/auth/token-service.js';

const SIGNING_SECRET = 'test-signing-secret-thirty-two-chars-or-more-please';
const WORKER = 'worker-a';

const check = (name: AiStatus['checks'][number]['name'], ok = true) => ({
  name,
  ok,
  detail: ok ? 'ok' : `${name} is down`,
});
const AVAILABLE: AiStatus = {
  available: true,
  definitionsAvailable: true,
  checks: (['enabled', 'database', 'schema', 'models', 'runner'] as const).map((n) => check(n)),
};
const DEFINITIONS_DOWN: AiStatus = {
  available: false,
  definitionsAvailable: false,
  checks: [check('enabled'), check('database', false)],
};

const definition: AgentDefinition = {
  instructions: 'Record which team owns a service.',
  model: 'gemini',
  limits: { maxSteps: 10, maxTokens: 100_000, timeoutSeconds: 300, dailyTokens: 1_000_000 },
  grants: { services: { graph: { read: 'allow', write: 'ask', delete: 'off' } }, tools: {} },
  output: { schema: null },
};

class RecordingQueue {
  enqueued: string[] = [];
  failing = false;
  async enqueue(runId: string): Promise<void> {
    if (this.failing) throw new Error('OOM command not allowed');
    this.enqueued.push(runId);
  }
}

function authConfig(): Config {
  const base = makeTestConfig();
  return {
    ...base,
    accessControl: {
      ...base.accessControl,
      auth: {
        ...base.accessControl.auth,
        enabled: true,
        providers: {
          ...base.accessControl.auth.providers,
          oidc: {
            ...base.accessControl.auth.providers.oidc,
            enabled: true,
            issuerUrl: 'https://idp.example.com',
            clientId: 'oidc-test-client',
            displayName: 'Example IdP',
          },
        },
        admins: ['admin@example.com'],
        allowList: [],
        session: { ...base.accessControl.auth.session, secure: false },
      },
    },
  };
}

const stubOidc = {
  async startAuthorization() {
    return { url: 'https://idp.example.com/authorize', state: 's', codeVerifier: 'v' };
  },
  async exchange() {
    return { sub: 'sub', email: 'member@example.com', displayName: 'Member' };
  },
} as unknown as OidcProvider;

// Bearer tokens stand in for signed-in people with given capabilities.
const PRINCIPALS: Record<string, string[]> = {
  author: ['agents:read', 'agents:write'],
  other: ['agents:read'],
  noread: [],
  approver: ['agents:read', 'approvals:decide'],
  boss: ['*'],
};
const tokenService = {
  validate: async (plaintext: string) =>
    PRINCIPALS[plaintext]
      ? { id: plaintext, ownerEmail: `${plaintext}@example.com`, scopes: PRINCIPALS[plaintext] }
      : null,
} as unknown as TokenService;

describe.skipIf(!DATABASE_TEST_URL)('approvals routes — Postgres integration', () => {
  let database: TestDatabase;
  let agents: AgentStore;
  let runs: RunStore;
  let approvals: ApprovalStore;
  let authorAgentId: string;
  let otherAgentId: string;
  const queue = new RecordingQueue();
  let status: AiStatus = AVAILABLE;
  const aiStatus = { status: async () => status } as unknown as AiStatusService;
  let server: FastifyInstance;

  beforeAll(async () => {
    database = await createMigratedTestDatabase();
    agents = new AgentStore(database.db);
    runs = new RunStore(database.db);
    approvals = new ApprovalStore(database.db);
    authorAgentId = (
      await agents.create({
        slug: 'owners',
        name: 'Owners',
        definition,
        actor: 'author@example.com',
      })
    ).id;
    otherAgentId = (
      await agents.create({
        slug: 'labels',
        name: 'Labels',
        definition,
        actor: 'someone@example.com',
      })
    ).id;
    process.env.SHIPIT_SESSION_SECRET = SIGNING_SECRET;
    server = await createServer({
      config: authConfig(),
      redis: new RedisMock() as unknown as Redis,
      resolved: makeTestResolved(),
      oidcProvider: stubOidc,
      tokenService,
      agentStore: agents,
      runStore: runs,
      approvalStore: approvals,
      runQueue: queue,
      aiStatus,
    });
    await server.ready();
  });
  afterAll(async () => {
    await server.close();
    delete process.env.SHIPIT_SESSION_SECRET;
    await database.drop();
  });
  beforeEach(async () => {
    await database.db.query('DELETE FROM runs');
    queue.enqueued = [];
    queue.failing = false;
    status = AVAILABLE;
  });

  /** A run parked on one approval, as the loop leaves it. */
  async function parked(
    agentId = authorAgentId,
  ): Promise<{ run: RunRecord; approval: ApprovalRecord }> {
    const run = await runs.create({
      agentId,
      agentVersion: 1,
      definition,
      triggerKind: 'manual',
      triggeredBy: 'member@example.com',
      mode: 'task',
      input: { text: 'Record the owner of payments-api.' },
      messages: [{ role: 'user', content: 'Record the owner of payments-api.' }],
    });
    await runs.claim(run.id, WORKER, 60);
    const input = { entity: 'payments-api' };
    const { approval } = await approvals.open(
      {
        runId: run.id,
        callId: 'call_1',
        messageSeq: 1,
        toolId: 'graph.set_owner',
        service: 'graph',
        effect: 'write',
        policy: 'ask',
        decision: 'ask',
        status: 'pending',
        input,
        inputHash: hashToolInput(input),
      },
      { summary: 'graph.set_owner payments-api', ttlHours: 24 },
      WORKER,
    );
    await runs.waitForApproval(run.id, WORKER);
    return { run, approval };
  }

  const as = (who: string) => ({ authorization: `Bearer ${who}` });
  const list = (who: string, query = '') =>
    server.inject({ method: 'GET', url: `/api/approvals${query}`, headers: as(who) });
  const decide = (who: string, id: string, payload: unknown) =>
    server.inject({
      method: 'POST',
      url: `/api/approvals/${id}/decision`,
      headers: as(who),
      payload: payload as Record<string, unknown>,
    });

  it('lists the pending approvals an admin can decide', async () => {
    const mine = await parked(authorAgentId);
    const theirs = await parked(otherAgentId);
    const res = await list('boss');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.total).toBe(2);
    expect(body.items.map((a: { id: string }) => a.id).sort()).toEqual(
      [mine.approval.id, theirs.approval.id].sort(),
    );
    expect(body.items[0]).toMatchObject({
      agentName: expect.any(String),
      toolId: 'graph.set_owner',
    });
    expect((await list('approver')).json().total).toBe(2);
  });

  it('lists only approvals on agents a member created', async () => {
    const mine = await parked(authorAgentId);
    await parked(otherAgentId);
    const body = (await list('author')).json();
    expect(body.total).toBe(1);
    expect(body.items[0].id).toBe(mine.approval.id);
    expect((await list('other')).json()).toEqual({ items: [], total: 0 });
  });

  it('filters by status and pages', async () => {
    const one = await parked();
    await parked();
    await decide('boss', one.approval.id, { decision: 'deny' });
    expect((await list('boss')).json().total).toBe(1);
    expect((await list('boss', '?status=denied')).json().total).toBe(1);
    expect((await list('boss', '?limit=1')).json().items).toHaveLength(1);
    const bad = await list('boss', '?status=maybe');
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('needs agents:read to list', async () => {
    expect((await list('noread')).statusCode).toBe(403);
  });

  it('approves, resumes the run and queues it', async () => {
    const { run, approval } = await parked();
    const res = await decide('author', approval.id, { decision: 'approve' });
    expect(res.statusCode).toBe(200);
    expect(res.json().approval).toMatchObject({
      id: approval.id,
      status: 'approved',
      decidedBy: 'author@example.com',
    });
    expect((await runs.get(run.id))!.status).toBe('queued');
    expect(queue.enqueued).toEqual([run.id]);
  });

  it('denies with a reason', async () => {
    const { run, approval } = await parked();
    const res = await decide('approver', approval.id, {
      decision: 'deny',
      reason: '  not this service  ',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().approval).toMatchObject({
      status: 'denied',
      reason: 'not this service',
      decidedBy: 'approver@example.com',
    });
    expect(queue.enqueued).toEqual([run.id]);
  });

  it('treats a blank reason as none', async () => {
    const { approval } = await parked();
    const res = await decide('boss', approval.id, { decision: 'approve', reason: '   ' });
    expect(res.statusCode).toBe(200);
    expect(res.json().approval.reason).toBeNull();
  });

  it('refuses a person who is neither an admin nor the agent’s author', async () => {
    const { run, approval } = await parked();
    const res = await decide('other', approval.id, { decision: 'approve' });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
    expect((await approvals.get(approval.id))!.status).toBe('pending');
    expect((await runs.get(run.id))!.status).toBe('waiting_approval');
    expect(queue.enqueued).toEqual([]);
  });

  it('answers 404 for an unknown approval', async () => {
    const res = await decide('boss', '00000000-0000-0000-0000-000000000000', {
      decision: 'approve',
    });
    expect([res.statusCode, res.json().error.code]).toEqual([404, 'NOT_FOUND']);
    expect((await decide('boss', 'not-an-id', { decision: 'approve' })).statusCode).toBe(404);
  });

  it('answers 409 for an approval already decided', async () => {
    const { approval } = await parked();
    await decide('boss', approval.id, { decision: 'approve' });
    const res = await decide('boss', approval.id, { decision: 'deny' });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      error: { code: 'APPROVAL_NOT_PENDING' },
      status: 'approved',
    });
  });

  it('refuses a reason over 500 characters, and a bad body', async () => {
    const { approval } = await parked();
    const long = await decide('boss', approval.id, { decision: 'deny', reason: 'x'.repeat(501) });
    expect(long.statusCode).toBe(400);
    expect(long.json().error.code).toBe('VALIDATION_ERROR');
    for (const payload of [{}, { decision: 'maybe' }, { decision: 'deny', reason: 5 }]) {
      expect((await decide('boss', approval.id, payload)).statusCode).toBe(400);
    }
    expect((await approvals.get(approval.id))!.status).toBe('pending');
    const ok = await decide('boss', approval.id, { decision: 'deny', reason: 'x'.repeat(500) });
    expect(ok.statusCode).toBe(200);
  });

  it('still records a decision when the run queue is down', async () => {
    const { run, approval } = await parked();
    queue.failing = true;
    const res = await decide('boss', approval.id, { decision: 'approve' });
    expect(res.statusCode).toBe(200);
    expect(res.json().approval.status).toBe('approved');
    expect((await runs.get(run.id))!.status).toBe('queued');
    expect(queue.enqueued).toEqual([]);
  });

  it('answers 503 when agent definitions are unavailable', async () => {
    const { approval } = await parked();
    status = DEFINITIONS_DOWN;
    const listed = await list('boss');
    expect(listed.statusCode).toBe(503);
    expect(listed.json().error.code).toBe('AI_UNAVAILABLE');
    const res = await decide('boss', approval.id, { decision: 'approve' });
    expect(res.statusCode).toBe(503);
    expect((await approvals.get(approval.id))!.status).toBe('pending');
  });
});
