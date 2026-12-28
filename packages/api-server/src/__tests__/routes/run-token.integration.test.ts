// Run tokens against a real Postgres: the runner calls the API as the agent,
// and only while the run is running.
import { randomBytes } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import RedisMock from 'ioredis-mock';
import type { Redis } from 'ioredis';
import type { FastifyInstance } from 'fastify';
import type { Config, RequestContext } from '@shipit-ai/shared';
import {
  AgentStore,
  RunStore,
  RunTokens,
  type AgentDefinition,
  type RunRecord,
} from '@shipit-ai/agents';
import {
  createMigratedTestDatabase,
  DATABASE_TEST_URL,
  type TestDatabase,
} from '@shipit-ai/agents/testing';
import { createServer } from '../../server.js';
import { makeTestConfig, makeTestResolved } from '../test-config.js';
import type { OidcProvider } from '../../services/auth/oidc-provider.js';
import type { TokenService } from '../../services/auth/token-service.js';

const SIGNING_SECRET = 'test-signing-secret-thirty-two-chars-or-more-please';
const WORKER = 'worker-a';

const definition: AgentDefinition = {
  instructions: 'Record which team owns a service.',
  model: 'gemini',
  limits: { maxSteps: 10, maxTokens: 100_000, timeoutSeconds: 300, dailyTokens: 1_000_000 },
  grants: { services: { graph: { read: 'allow', write: 'allow', delete: 'off' } }, tools: {} },
  output: { schema: null },
};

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

const tokenService = {
  validate: async (plaintext: string) =>
    plaintext === 'personal-token'
      ? { id: 'tok-1', ownerEmail: 'member@example.com', scopes: ['graph:read'] }
      : null,
} as unknown as TokenService;

describe.skipIf(!DATABASE_TEST_URL)('run tokens — Postgres integration', () => {
  let database: TestDatabase;
  let runs: RunStore;
  let agentId: string;
  const runTokens = RunTokens.fromBase64Key(randomBytes(32).toString('base64'))!;
  const captured: { ctx?: RequestContext } = {};
  let signedIn: FastifyInstance;
  let signInOff: FastifyInstance;

  async function withProbe(server: FastifyInstance): Promise<FastifyInstance> {
    server.get('/_probe/ctx', async (request) => {
      captured.ctx = request.ctx;
      return { ok: true };
    });
    await server.ready();
    return server;
  }

  beforeAll(async () => {
    database = await createMigratedTestDatabase();
    runs = new RunStore(database.db);
    agentId = (
      await new AgentStore(database.db).create({
        slug: 'owners',
        name: 'Owners',
        definition,
        actor: 'author@example.com',
      })
    ).id;
    process.env.SHIPIT_SESSION_SECRET = SIGNING_SECRET;
    signedIn = await withProbe(
      await createServer({
        config: authConfig(),
        redis: new RedisMock() as unknown as Redis,
        resolved: makeTestResolved(),
        oidcProvider: stubOidc,
        tokenService,
        runStore: runs,
        runTokens,
      }),
    );
    signInOff = await withProbe(
      await createServer({ config: makeTestConfig(), runStore: runs, runTokens }),
    );
  });
  afterAll(async () => {
    await signedIn.close();
    await signInOff.close();
    delete process.env.SHIPIT_SESSION_SECRET;
    await database.drop();
  });
  beforeEach(async () => {
    await database.db.query('DELETE FROM runs');
    captured.ctx = undefined;
  });

  async function queued(): Promise<RunRecord> {
    return runs.create({
      agentId,
      agentVersion: 1,
      definition,
      triggerKind: 'manual',
      triggeredBy: 'member@example.com',
      mode: 'task',
      input: { text: 'Record the owner of payments-api.' },
      messages: [{ role: 'user', content: 'Record the owner of payments-api.' }],
    });
  }

  async function running(): Promise<RunRecord> {
    const run = await queued();
    await runs.claim(run.id, WORKER, 60);
    return run;
  }

  const probe = (server: FastifyInstance, token: string) =>
    server.inject({
      method: 'GET',
      url: '/_probe/ctx',
      headers: { authorization: `Bearer ${token}` },
    });

  it('turns a run token into the agent’s principal while the run is running', async () => {
    const run = await running();
    const response = await probe(signedIn, runTokens.mint(run.id));
    expect(response.statusCode).toBe(200);
    expect(captured.ctx?.user).toEqual({
      id: `agent:${agentId}`,
      email: '',
      displayName: `agent:${agentId}`,
      provider: 'agent',
      role: 'member',
      capabilities: ['graph:read', 'graph:write'],
      runId: run.id,
    });
  });

  it('refuses a run token once the run has ended', async () => {
    const run = await running();
    const token = runTokens.mint(run.id);
    expect((await probe(signedIn, token)).statusCode).toBe(200);
    await runs.finish(run.id, { status: 'succeeded', output: null }, WORKER);
    const response = await probe(signedIn, token);
    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe('TOKEN_INVALID');
  });

  it('refuses a run token while the run is not running', async () => {
    const waiting = await queued();
    const parked = await running();
    await runs.waitForInput(parked.id, WORKER);
    for (const run of [waiting, parked]) {
      const response = await probe(signedIn, runTokens.mint(run.id));
      expect(response.statusCode).toBe(401);
      expect(response.json().error.code).toBe('TOKEN_INVALID');
    }
  });

  it('refuses a run token for a run that does not exist', async () => {
    const run = await running();
    await database.db.query('DELETE FROM runs WHERE id = $1', [run.id]);
    const response = await probe(signedIn, runTokens.mint(run.id));
    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe('TOKEN_INVALID');
  });

  it('honours a run token with sign-in off', async () => {
    const run = await running();
    const response = await probe(signInOff, runTokens.mint(run.id));
    expect(response.statusCode).toBe(200);
    expect(captured.ctx?.user).toMatchObject({
      id: `agent:${agentId}`,
      provider: 'agent',
      runId: run.id,
    });
  });

  it('keeps personal tokens working', async () => {
    const response = await probe(signedIn, 'personal-token');
    expect(response.statusCode).toBe(200);
    expect(captured.ctx?.user).toMatchObject({ id: 'token:tok-1', provider: 'mcp-token' });
  });
});
