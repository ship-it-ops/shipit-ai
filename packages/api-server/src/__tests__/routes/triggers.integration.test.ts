// The trigger definitions API against a real Postgres: the store's conditional
// writes and the schema's checks are part of what these routes promise.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import RedisMock from 'ioredis-mock';
import type { Redis } from 'ioredis';
import type { FastifyInstance } from 'fastify';
import type { Config } from '@shipit-ai/shared';
import {
  AgentStore,
  SecretBox,
  TriggerStore,
  type AgentDefinition,
  type AgentRecord,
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
const KEY_DETAIL =
  'SHIPIT_AGENT_PLATFORM_KEY is not set, or is not 32 bytes of base64. Webhook triggers need it.';
const UNKNOWN_ID = '00000000-0000-0000-0000-000000000000';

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
const NO_KEY: AiStatus = {
  ...AVAILABLE,
  checks: [...AVAILABLE.checks, { name: 'key', ok: false, detail: KEY_DETAIL, optional: true }],
};
const NO_DATABASE: AiStatus = {
  available: false,
  definitionsAvailable: false,
  checks: [check('enabled'), check('database', false), check('schema', false)],
};

const definition: AgentDefinition = {
  instructions: 'Answer questions about service ownership.',
  model: 'gemini',
  limits: { maxSteps: 10, maxTokens: 100_000, timeoutSeconds: 300, dailyTokens: 1_000_000 },
  grants: { services: { graph: { read: 'allow', write: 'off', delete: 'off' } }, tools: {} },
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

// Bearer tokens stand in for signed-in people with given capabilities.
const PRINCIPALS: Record<string, string[]> = {
  member: ['agents:read', 'agents:run'],
  boss: ['*'],
};
const tokenService = {
  validate: async (plaintext: string) =>
    PRINCIPALS[plaintext]
      ? { id: plaintext, ownerEmail: `${plaintext}@example.com`, scopes: PRINCIPALS[plaintext] }
      : null,
} as unknown as TokenService;

describe.skipIf(!DATABASE_TEST_URL)('triggers routes — Postgres integration', () => {
  let database: TestDatabase;
  let agents: AgentStore;
  let triggers: TriggerStore;
  const secretBox = SecretBox.fromBase64Key(Buffer.alloc(32, 7).toString('base64'))!;
  let notified = 0;
  let status: AiStatus = AVAILABLE;
  const aiStatus = { status: async () => status } as unknown as AiStatusService;

  beforeAll(async () => {
    database = await createMigratedTestDatabase();
    agents = new AgentStore(database.db);
    triggers = new TriggerStore(database.db);
  });
  afterAll(async () => {
    await database.drop();
  });
  beforeEach(async () => {
    await database.db.query('DELETE FROM triggers');
    await database.db.query('DELETE FROM agent_versions');
    await database.db.query('DELETE FROM agents');
    notified = 0;
    status = AVAILABLE;
  });

  const newAgent = (): Promise<AgentRecord> =>
    agents.create({
      slug: `owners-${Math.random().toString(36).slice(2, 8)}`,
      name: 'Owners',
      definition,
      actor: 'author@example.com',
    });

  const options = () => ({
    agentStore: agents,
    triggerStore: triggers,
    secretBox,
    notifyTriggersChanged: () => {
      notified += 1;
    },
    aiStatus,
  });

  const schedule = (targetId: string) => ({
    targetId,
    kind: 'schedule',
    config: { cron: '0 8 * * 1' },
  });
  const webhook = (targetId: string) => ({ targetId, kind: 'webhook', config: {} });

  describe('as the local dev user (auth off, every capability)', () => {
    let server: FastifyInstance;

    beforeAll(async () => {
      server = await createServer({ config: makeTestConfig(), ...options() });
      await server.ready();
    });
    afterAll(async () => {
      await server.close();
    });

    const post = (payload: Record<string, unknown>) =>
      server.inject({ method: 'POST', url: '/api/triggers', payload });
    const get = (id: string) => server.inject({ method: 'GET', url: `/api/triggers/${id}` });
    const put = (id: string, payload: Record<string, unknown>, ifMatch?: string) =>
      server.inject({
        method: 'PUT',
        url: `/api/triggers/${id}`,
        headers: ifMatch ? { 'if-match': ifMatch } : {},
        payload,
      });
    const rotate = (id: string) =>
      server.inject({ method: 'POST', url: `/api/triggers/${id}/rotate-secret` });

    it('creates a schedule trigger and tells the runner', async () => {
      const agent = await newAgent();
      const res = await post(schedule(agent.id));
      expect(res.statusCode).toBe(201);
      expect(res.headers.etag).toBe('"1"');
      expect(res.json()).toMatchObject({
        targetId: agent.id,
        kind: 'schedule',
        config: { cron: '0 8 * * 1', timezone: 'UTC' },
        writePolicy: 'as_granted',
        enabled: true,
        hasSecret: false,
        webhookPath: null,
        createdBy: 'dev@shipit.local',
      });
      expect(res.json()).not.toHaveProperty('secret');
      expect(notified).toBe(1);
    });

    it('returns a webhook secret once and never again', async () => {
      const { id: targetId } = await newAgent();
      const created = await post(webhook(targetId));
      expect(created.statusCode).toBe(201);
      expect(created.json().secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(created.json().webhookPath).toBe(`/api/triggers/${created.json().id}/webhook`);
      expect(created.json()).toMatchObject({ hasSecret: true, writePolicy: 'always_ask' });
      expect((await get(created.json().id)).body).not.toContain(created.json().secret);
      // What was stored is the sealed form of what was shown.
      const sealed = (await triggers.sealedSecret(created.json().id))!;
      expect(secretBox.open(sealed)).toBe(created.json().secret);
      expect(notified).toBe(0);
    });

    it('cannot create a webhook trigger without the platform key', async () => {
      const { id: targetId } = await newAgent();
      // With a status service its own check is answered; without one in the
      // status, the route states the same thing itself.
      for (const reported of [NO_KEY, AVAILABLE]) {
        status = reported;
        const keyless = await createServer({
          config: makeTestConfig(),
          ...options(),
          secretBox: null,
        });
        const res = await keyless.inject({
          method: 'POST',
          url: '/api/triggers',
          payload: webhook(targetId),
        });
        expect(res.statusCode).toBe(503);
        expect(res.json().error.code).toBe('AI_UNAVAILABLE');
        expect(res.json().checks).toMatchObject([{ name: 'key', ok: false, detail: KEY_DETAIL }]);
        await keyless.close();
      }
      expect(await triggers.listForTarget(targetId)).toEqual([]);
    });

    it('names the field of an invalid schedule', async () => {
      const agent = await newAgent();
      const res = await post({ ...schedule(agent.id), config: { cron: 'every monday' } });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
      expect(res.json().issues[0].path).toBe('config.cron');
      expect(notified).toBe(0);
    });

    it('names an unknown key and a missing target', async () => {
      const agent = await newAgent();
      const unknown = await post({ ...schedule(agent.id), secret: 'mine' });
      expect([unknown.statusCode, unknown.json().issues[0].path]).toEqual([400, 'secret']);
      const { targetId: _targetId, ...untargeted } = schedule(agent.id);
      const missing = await post(untargeted);
      expect([missing.statusCode, missing.json().issues[0].path]).toEqual([400, 'targetId']);
      const list = await server.inject({ method: 'GET', url: '/api/triggers' });
      expect([list.statusCode, list.json().issues[0].path]).toEqual([400, 'targetId']);
    });

    it('refuses a trigger for an agent that is archived', async () => {
      const agent = await newAgent();
      await agents.archive(agent.id, undefined, 'author@example.com');
      for (const targetId of [agent.id, UNKNOWN_ID, 'not-an-id']) {
        const res = await post(schedule(targetId));
        expect([res.statusCode, res.json().error.code], targetId).toEqual([404, 'NOT_FOUND']);
      }
    });

    it('refuses a trigger on the agent’s own runs', async () => {
      const agent = await newAgent();
      // The same id in another letter case is still the same agent.
      for (const sourceId of [agent.id, agent.id.toUpperCase()]) {
        const res = await post({
          targetId: agent.id,
          kind: 'run_completed',
          config: { sourceId },
        });
        expect(res.statusCode).toBe(400);
        expect(res.json().issues[0]).toMatchObject({
          path: 'config.sourceId',
          message: 'An agent cannot be triggered by its own runs.',
        });
      }
    });

    it('takes another live agent as the source, and only a live one', async () => {
      const target = await newAgent();
      const source = await newAgent();
      const body = (sourceId: string) => ({
        targetId: target.id,
        kind: 'run_completed',
        config: { sourceId },
      });
      const created = await post(body(source.id));
      expect(created.statusCode).toBe(201);
      expect(created.json().config).toEqual({
        sourceKind: 'agent',
        sourceId: source.id,
        on: 'succeeded',
      });
      await agents.archive(source.id, undefined, 'author@example.com');
      const repointed = await put(created.json().id, { config: { sourceId: source.id } });
      for (const res of [await post(body(source.id)), repointed]) {
        expect([res.statusCode, res.json().issues[0].path]).toEqual([400, 'config.sourceId']);
      }
    });

    it('can turn off a trigger whose source agent was archived', async () => {
      const target = await newAgent();
      const source = await newAgent();
      const config = { sourceId: source.id };
      const { id } = (await post({ targetId: target.id, kind: 'run_completed', config })).json();
      await agents.archive(source.id, undefined, 'author@example.com');
      const res = await put(id, { enabled: false });
      expect(res.statusCode).toBe(200);
      expect(await triggers.get(id)).toMatchObject({ enabled: false });
      const edited = await put(id, { inputTemplate: 'Again', writePolicy: 'always_ask' });
      expect(edited.json()).toMatchObject({ inputTemplate: 'Again', writePolicy: 'always_ask' });
      const withConfig = await put(id, { config });
      expect([withConfig.statusCode, withConfig.json().issues[0].path]).toEqual([
        400,
        'config.sourceId',
      ]);
    });

    it('changes what a PUT names and keeps the rest', async () => {
      const agent = await newAgent();
      const created = (await post({ ...schedule(agent.id), inputTemplate: 'Weekly' })).json();
      notified = 0;
      const res = await put(created.id, { enabled: false }, '"1"');
      expect(res.statusCode).toBe(200);
      expect(res.headers.etag).toBe('"2"');
      expect(res.json()).toMatchObject({
        config: { cron: '0 8 * * 1', timezone: 'UTC' },
        inputTemplate: 'Weekly',
        enabled: false,
        webhookPath: null,
      });
      expect(notified).toBe(1);
      const cleared = await put(created.id, { inputTemplate: null });
      expect(cleared.json()).toMatchObject({ inputTemplate: null, enabled: false, revision: 3 });
      const bad = await put(created.id, { config: { cron: '* *' } });
      expect([bad.statusCode, bad.json().issues[0].path]).toEqual([400, 'config.cron']);
      const none = await put(created.id, { config: null });
      expect([none.statusCode, none.json().issues[0].path]).toEqual([400, 'config']);
    });

    it('refuses a stale If-Match with the server revision', async () => {
      const agent = await newAgent();
      const { id } = (await post(schedule(agent.id))).json();
      await put(id, { enabled: false }, '"1"');
      notified = 0;
      for (const res of [
        await put(id, { enabled: true }, '"1"'),
        await server.inject({
          method: 'DELETE',
          url: `/api/triggers/${id}`,
          headers: { 'if-match': '"1"' },
        }),
      ]) {
        expect(res.statusCode).toBe(409);
        expect(res.json()).toMatchObject({
          error: { code: 'VERSION_CONFLICT' },
          serverRevision: 2,
        });
      }
      expect(notified).toBe(0);
      expect((await put(id, {}, 'abc')).json().issues[0].path).toBe('If-Match');
    });

    it('does not let a PUT change the kind or the target', async () => {
      const agent = await newAgent();
      const other = await newAgent();
      const { id } = (await post(schedule(agent.id))).json();
      for (const [key, value] of [
        ['kind', 'webhook'],
        ['targetId', other.id],
        ['createdBy', 'someone@example.com'],
      ] as const) {
        const res = await put(id, { [key]: value });
        expect([res.statusCode, res.json().issues[0].path], key).toEqual([400, key]);
      }
      expect((await triggers.get(id))!.revision).toBe(1);
    });

    it('deletes a trigger, telling the runner of a schedule only', async () => {
      const agent = await newAgent();
      const a = (await post(schedule(agent.id))).json();
      const b = (await post(webhook(agent.id))).json();
      notified = 0;
      for (const [id, calls] of [
        [b.id, 0],
        [a.id, 1],
      ] as const) {
        const res = await server.inject({ method: 'DELETE', url: `/api/triggers/${id}` });
        expect(res.statusCode).toBe(204);
        expect(notified).toBe(calls);
      }
      const gone = await get(a.id);
      expect([gone.statusCode, gone.json().error.code]).toEqual([404, 'NOT_FOUND']);
      expect((await put(a.id, {})).statusCode).toBe(404);
      expect((await rotate(UNKNOWN_ID)).statusCode).toBe(404);
    });

    it('replaces a webhook secret, and refuses to for a schedule', async () => {
      const agent = await newAgent();
      const hook = (await post(webhook(agent.id))).json();
      const res = await rotate(hook.id);
      expect(res.statusCode).toBe(200);
      expect(res.headers.etag).toBe('"2"');
      expect(res.json().secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(res.json().secret).not.toBe(hook.secret);
      expect(res.json().webhookPath).toBe(hook.webhookPath);
      expect(secretBox.open((await triggers.sealedSecret(hook.id))!)).toBe(res.json().secret);

      const timed = (await post(schedule(agent.id))).json();
      const refused = await rotate(timed.id);
      expect([refused.statusCode, refused.json().error.code]).toEqual([409, 'NOT_A_WEBHOOK']);
    });

    it('lists an agent’s triggers with their last firing', async () => {
      const agent = await newAgent();
      const timed = (await post(schedule(agent.id))).json();
      const hook = (await post(webhook(agent.id))).json();
      await post(schedule((await newAgent()).id));
      await database.db.query(
        `INSERT INTO trigger_firings (trigger_id, dedupe_key, outcome, detail)
         VALUES ($1, 'k1', 'skipped', 'The input is empty.')`,
        [timed.id],
      );
      const res = await server.inject({
        method: 'GET',
        url: `/api/triggers?targetId=${agent.id}`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.body).not.toContain(hook.secret);
      expect(res.json().items).toMatchObject([
        { id: hook.id, webhookPath: hook.webhookPath, lastFiring: null },
        {
          id: timed.id,
          webhookPath: null,
          lastFiring: { outcome: 'skipped', detail: 'The input is empty.' },
        },
      ]);
    });

    it('turns an agent’s triggers off when the agent is archived', async () => {
      const agent = await newAgent();
      const timed = (await post(schedule(agent.id))).json();
      const hook = (await post(webhook(agent.id))).json();
      notified = 0;
      const res = await server.inject({ method: 'DELETE', url: `/api/agents/${agent.id}` });
      expect(res.statusCode).toBe(204);
      for (const id of [timed.id, hook.id]) {
        expect(await triggers.get(id)).toMatchObject({
          enabled: false,
          updatedBy: 'dev@shipit.local',
        });
      }
      expect(notified).toBe(1);
      // And they cannot be turned back on.
      expect((await put(timed.id, { enabled: true })).statusCode).toBe(404);
    });

    it('archives without telling the runner when no schedule was on', async () => {
      const agent = await newAgent();
      await post(webhook(agent.id));
      const res = await server.inject({ method: 'DELETE', url: `/api/agents/${agent.id}` });
      expect(res.statusCode).toBe(204);
      expect(notified).toBe(0);
    });

    it('still archives when turning the triggers off fails', async () => {
      const agent = await newAgent();
      const failing = new TriggerStore(database.db);
      failing.disableForTarget = async () => {
        throw new Error('connection terminated');
      };
      const broken = await createServer({
        config: makeTestConfig(),
        ...options(),
        triggerStore: failing,
      });
      const res = await broken.inject({ method: 'DELETE', url: `/api/agents/${agent.id}` });
      expect(res.statusCode).toBe(204);
      expect((await agents.get(agent.id))!.archivedAt).not.toBeNull();
      expect(notified).toBe(0);
      await broken.close();
    });

    it('can turn off a trigger whose own agent was archived', async () => {
      const agent = await newAgent();
      const { id } = (await post(schedule(agent.id))).json();
      // The archive goes through, the triggers stay on.
      const failing = new TriggerStore(database.db);
      failing.disableForTarget = async () => {
        throw new Error('connection terminated');
      };
      const broken = await createServer({
        config: makeTestConfig(),
        ...options(),
        triggerStore: failing,
      });
      await broken.inject({ method: 'DELETE', url: `/api/agents/${agent.id}` });
      await broken.close();
      expect(await triggers.get(id)).toMatchObject({ enabled: true });

      for (const payload of [{ enabled: true }, { inputTemplate: 'Still on' }]) {
        const res = await put(id, payload);
        expect([res.statusCode, res.json().error.code]).toEqual([404, 'NOT_FOUND']);
      }
      const off = await put(id, { enabled: false });
      expect(off.statusCode).toBe(200);
      expect(await triggers.get(id)).toMatchObject({ enabled: false, revision: 2 });
      expect((await put(id, { enabled: true })).statusCode).toBe(404);
    });

    it('changes only the fields the request names', async () => {
      const agent = await newAgent();
      const before = (await post(schedule(agent.id))).json();
      const patches: unknown[] = [];
      const recording = new TriggerStore(database.db);
      const update = recording.update.bind(recording);
      recording.update = async (id, expected, patch, actor) => {
        patches.push(patch);
        return update(id, expected, patch, actor);
      };
      const watched = await createServer({
        config: makeTestConfig(),
        ...options(),
        triggerStore: recording,
      });
      const res = await watched.inject({
        method: 'PUT',
        url: `/api/triggers/${before.id}`,
        payload: { inputTemplate: 'x' },
      });
      await watched.close();
      expect(res.statusCode).toBe(200);
      expect(patches).toStrictEqual([{ inputTemplate: 'x' }]);
      expect(await triggers.get(before.id)).toMatchObject({
        inputTemplate: 'x',
        enabled: before.enabled,
        config: before.config,
        writePolicy: before.writePolicy,
      });
    });

    it('answers 503 with the failing checks when the database is missing', async () => {
      status = NO_DATABASE;
      const bare = await createServer({ config: makeTestConfig(), aiStatus });
      const res = await bare.inject({ method: 'GET', url: `/api/triggers/${UNKNOWN_ID}` });
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe('AI_UNAVAILABLE');
      expect(res.json().checks).toEqual([check('database', false), check('schema', false)]);
      await bare.close();
    });
  });

  describe('as signed-in people (auth on)', () => {
    let server: FastifyInstance;

    beforeAll(async () => {
      process.env.SHIPIT_SESSION_SECRET = SIGNING_SECRET;
      server = await createServer({
        config: authConfig(),
        redis: new RedisMock() as unknown as Redis,
        resolved: makeTestResolved(),
        oidcProvider: stubOidc,
        tokenService,
        ...options(),
      });
      await server.ready();
    });
    afterAll(async () => {
      await server.close();
      delete process.env.SHIPIT_SESSION_SECRET;
    });

    const as = (who: string) => ({ authorization: `Bearer ${who}` });

    it('refuses every trigger route to a member', async () => {
      const agent = await newAgent();
      const made = await server.inject({
        method: 'POST',
        url: '/api/triggers',
        headers: as('boss'),
        payload: webhook(agent.id),
      });
      expect(made.statusCode).toBe(201);
      const one = `/api/triggers/${made.json().id}`;
      for (const [method, url, payload] of [
        ['GET', `/api/triggers?targetId=${agent.id}`, undefined],
        ['POST', '/api/triggers', webhook(agent.id)],
        ['GET', one, undefined],
        ['PUT', one, { enabled: false }],
        ['DELETE', one, undefined],
        ['POST', `${one}/rotate-secret`, undefined],
      ] as const) {
        const res = await server.inject({ method, url, headers: as('member'), payload });
        expect([res.statusCode, res.json().error.code], `${method} ${url}`).toEqual([
          403,
          'FORBIDDEN',
        ]);
      }
      expect((await triggers.get(made.json().id))!.revision).toBe(1);
    });
  });
});
