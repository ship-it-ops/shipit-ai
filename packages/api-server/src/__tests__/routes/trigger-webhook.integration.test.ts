// The inbound webhook against a real Postgres, a real firer and a real secret
// box: the signature is this route's whole authentication, so what is checked,
// in what order, and what each refusal looks like are the behaviour under test.
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import RedisMock from 'ioredis-mock';
import type { Redis } from 'ioredis';
import type { FastifyInstance } from 'fastify';
import type { Config } from '@shipit-ai/shared';
import {
  AgentStore,
  RunStore,
  SecretBox,
  TriggerFirer,
  TriggerStore,
  type AgentDefinition,
  type TriggerDraft,
  type TriggerFirerOptions,
  type TriggerRecord,
} from '@shipit-ai/agents';
import {
  createMigratedTestDatabase,
  DATABASE_TEST_URL,
  type TestDatabase,
} from '@shipit-ai/agents/testing';
import { createServer, RATE_LIMIT_PER_ADDRESS_MAX } from '../../server.js';
import { makeTestConfig, makeTestResolved } from '../test-config.js';
import type { AiStatus, AiStatusService } from '../../services/ai/ai-status-service.js';
import type { OidcProvider } from '../../services/auth/oidc-provider.js';

const SIGNING_SECRET = 'test-signing-secret-thirty-two-chars-or-more-please';
const KEY_DETAIL =
  'SHIPIT_AGENT_PLATFORM_KEY is not set, or is not 32 bytes of base64. Webhook triggers need it.';
const UNKNOWN_ID = '00000000-0000-0000-0000-000000000000';
const SECRET = 'the-webhook-secret-the-test-knows';
const BODY = '{"pr":{"n":7}}';
const ACTOR = 'admin@example.com';

const sign = (secret: string, body: string) =>
  `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

const check = (name: AiStatus['checks'][number]['name'], ok = true) => ({
  name,
  ok,
  detail: ok ? 'ok' : `${name} is down`,
});
const AVAILABLE: AiStatus = {
  available: true,
  definitionsAvailable: true,
  checks: (['enabled', 'database', 'schema', 'models', 'runner', 'key'] as const).map((n) =>
    check(n),
  ),
};
const NO_KEY: AiStatus = {
  ...AVAILABLE,
  checks: [
    ...AVAILABLE.checks.filter((c) => c.name !== 'key'),
    { name: 'key', ok: false, detail: KEY_DETAIL, optional: true },
  ],
};
const NO_RUNNER: AiStatus = {
  available: false,
  definitionsAvailable: true,
  checks: AVAILABLE.checks.map((c) => (c.name === 'runner' ? check('runner', false) : c)),
};

const definition: AgentDefinition = {
  instructions: 'Review the pull request.',
  model: 'gemini',
  limits: { maxSteps: 10, maxTokens: 100_000, timeoutSeconds: 300, dailyTokens: 1_000_000 },
  grants: { services: { graph: { read: 'allow', write: 'off', delete: 'off' } }, tools: {} },
  output: { schema: null },
};

const webhookDraft = (enabled = true): TriggerDraft => ({
  kind: 'webhook',
  config: {},
  inputTemplate: null,
  writePolicy: 'always_ask',
  enabled,
});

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

/** A queue that records what it was given, and refuses everything while `failing`. */
class RecordingQueue {
  enqueued: string[] = [];
  failing = false;
  async enqueue(runId: string): Promise<void> {
    if (this.failing) throw new Error('The queue is not reachable.');
    this.enqueued.push(runId);
  }
}

describe.skipIf(!DATABASE_TEST_URL)('POST /api/triggers/:id/webhook — Postgres integration', () => {
  let database: TestDatabase;
  let agents: AgentStore;
  let triggers: TriggerStore;
  let runs: RunStore;
  const secretBox = SecretBox.fromBase64Key(randomBytes(32).toString('base64'))!;
  const queue = new RecordingQueue();
  let firerLog: string[] = [];
  let status: AiStatus = AVAILABLE;
  const aiStatus = { status: async () => status } as unknown as AiStatusService;
  let server: FastifyInstance;
  let trigger: TriggerRecord;
  let slugs = 0;

  const makeFirer = (opts: Partial<TriggerFirerOptions> = {}) =>
    new TriggerFirer({
      db: database.db,
      queue,
      models: [{ key: 'gemini' }],
      maxRunsPerHour: 60,
      maxChainDepth: 10,
      log: (message) => firerLog.push(message),
      ...opts,
    });

  const options = () => ({
    triggerStore: triggers,
    triggerFirer: makeFirer(),
    secretBox,
    aiStatus,
  });

  /** A published agent with a webhook trigger whose secret is `secret`. */
  const makeWebhook = async (
    opts: { secret?: string; enabled?: boolean } = {},
  ): Promise<TriggerRecord> => {
    const slug = `reviewer-${++slugs}`;
    const agent = await agents.create({ slug, name: slug, definition, actor: ACTOR });
    await agents.publish(agent.id, undefined, 'v1', ACTOR);
    return triggers.create({
      targetId: agent.id,
      trigger: webhookDraft(opts.enabled ?? true),
      secretEnc: secretBox.seal(opts.secret ?? SECRET),
      actor: ACTOR,
    });
  };

  const deliver = (
    id: string,
    body: string | Buffer,
    headers: Record<string, string> = {},
    on: FastifyInstance = server,
  ) =>
    on.inject({
      method: 'POST',
      url: `/api/triggers/${id}/webhook`,
      headers: { 'content-type': 'application/json', ...headers },
      payload: body,
    });

  const signed = (delivery?: string, body: string = BODY) => ({
    'x-shipit-signature': sign(SECRET, body),
    ...(delivery !== undefined && { 'x-shipit-delivery': delivery }),
  });

  const runCount = async (triggerId: string): Promise<number> =>
    (
      await database.db.query<{ n: number }>(
        'SELECT count(*)::integer AS n FROM runs WHERE trigger_id = $1',
        [triggerId],
      )
    ).rows[0]!.n;

  const INVALID_SIGNATURE = { error: { code: 'INVALID_SIGNATURE' } };

  beforeAll(async () => {
    database = await createMigratedTestDatabase();
    agents = new AgentStore(database.db);
    triggers = new TriggerStore(database.db);
    runs = new RunStore(database.db);
    server = await createServer({ config: makeTestConfig(), ...options() });
    await server.ready();
  });
  afterAll(async () => {
    await server.close();
    await database.drop();
  });
  beforeEach(async () => {
    status = AVAILABLE;
    queue.failing = false;
    queue.enqueued = [];
    firerLog = [];
    trigger = await makeWebhook();
  });

  it('starts a run for a correctly signed delivery', async () => {
    const res = await deliver(trigger.id, '{"pr":{"n":7}}', {
      'x-shipit-signature': sign(SECRET, '{"pr":{"n":7}}'),
      'x-shipit-delivery': 'd-1',
    });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ outcome: 'started', runId: expect.any(String) });
    const run = await runs.get(res.json().runId);
    expect(run).toMatchObject({
      triggerKind: 'webhook',
      writePolicy: 'always_ask',
      input: { pr: { n: 7 } },
      triggerId: trigger.id,
    });
    expect(queue.enqueued).toEqual([res.json().runId]);
  });

  it('answers duplicate for a delivery id it has already run', async () => {
    const first = await deliver(trigger.id, BODY, signed('d-1'));
    expect(first.statusCode).toBe(202);
    const again = await deliver(trigger.id, BODY, signed('d-1'));
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ outcome: 'duplicate' });
    expect(await runCount(trigger.id)).toBe(1);
  });

  it('starts a run each time when no delivery id is sent', async () => {
    const first = await deliver(trigger.id, BODY, signed());
    const second = await deliver(trigger.id, BODY, signed());
    expect([first.statusCode, second.statusCode]).toEqual([202, 202]);
    expect(first.json().runId).not.toBe(second.json().runId);
    expect(await runCount(trigger.id)).toBe(2);
  });

  it.each([
    ['no signature header', undefined],
    ['a signature that is not sha256=<64 hex>', 'sha256=zz'],
    ['a signature made with another secret', sign('other', BODY)],
    ['a signature of a different body', sign(SECRET, BODY + ' ')],
  ])('refuses %s', async (_name, signature) => {
    const res = await deliver(
      trigger.id,
      BODY,
      signature === undefined ? {} : { 'x-shipit-signature': signature },
    );
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject(INVALID_SIGNATURE);
    expect(await runCount(trigger.id)).toBe(0);
  });

  it('answers an unknown trigger id exactly as it answers a bad signature', async () => {
    const bad = await deliver(trigger.id, BODY, { 'x-shipit-signature': sign('other', BODY) });
    expect(bad.statusCode).toBe(401);
    for (const id of [UNKNOWN_ID, 'not-a-uuid']) {
      const unknown = await deliver(id, BODY, signed());
      expect([unknown.statusCode, unknown.body], id).toEqual([bad.statusCode, bad.body]);
    }
    // A trigger that was deleted answers the same way.
    await triggers.delete(trigger.id, undefined);
    const deleted = await deliver(trigger.id, BODY, signed());
    expect([deleted.statusCode, deleted.body]).toEqual([bad.statusCode, bad.body]);
  });

  it('refuses a trigger of another kind the same way', async () => {
    const bad = await deliver(trigger.id, BODY, { 'x-shipit-signature': sign('other', BODY) });
    const timed = await triggers.create({
      targetId: trigger.targetId,
      trigger: {
        kind: 'schedule',
        config: { cron: '0 9 * * 1', timezone: 'UTC' },
        inputTemplate: null,
        writePolicy: 'as_granted',
        enabled: true,
      },
      secretEnc: null,
      actor: ACTOR,
    });
    // The database keeps a secret off a schedule; a store that hands one out
    // anyway shows it is the kind that is refused, not only the missing secret.
    const leaky = new TriggerStore(database.db);
    leaky.sealedSecret = async () => secretBox.seal(SECRET);
    const other = await createServer({
      config: makeTestConfig(),
      ...options(),
      triggerStore: leaky,
    });
    for (const on of [server, other]) {
      const res = await deliver(timed.id, BODY, signed(), on);
      expect([res.statusCode, res.body]).toEqual([bad.statusCode, bad.body]);
    }
    await other.close();
    expect(await runCount(timed.id)).toBe(0);
  });

  it('refuses a secret that does not open the same way', async () => {
    const bad = await deliver(trigger.id, BODY, { 'x-shipit-signature': sign('other', BODY) });
    const otherBox = SecretBox.fromBase64Key(randomBytes(32).toString('base64'))!;
    const other = await createServer({
      config: makeTestConfig(),
      ...options(),
      secretBox: otherBox,
    });
    const res = await deliver(trigger.id, BODY, signed(), other);
    await other.close();
    expect([res.statusCode, res.body]).toEqual([bad.statusCode, bad.body]);
    expect(await runCount(trigger.id)).toBe(0);
  });

  it('refuses a verified body that is not JSON', async () => {
    for (const body of ['not json', '']) {
      const res = await deliver(trigger.id, body, signed(undefined, body));
      expect([res.statusCode, res.json().error.code], JSON.stringify(body)).toEqual([
        400,
        'INVALID_BODY',
      ]);
    }
    expect(await runCount(trigger.id)).toBe(0);
  });

  it('refuses a verified body that holds U+0000', async () => {
    // Postgres cannot store U+0000 in text or jsonb: in a string, in a key, at any depth.
    for (const body of ['{"text":"a\\u0000b"}', '{"a\\u0000":1}', '[{"x":[1,{"y":"\\u0000"}]}]']) {
      const res = await deliver(trigger.id, body, signed(undefined, body));
      expect([res.statusCode, res.json()], body).toEqual([
        400,
        {
          error: {
            code: 'INVALID_BODY',
            message: 'The body contains a character the server cannot store (U+0000).',
          },
        },
      ]);
    }
    expect(await runCount(trigger.id)).toBe(0);
    // An escaped backslash before "u0000" is six ordinary characters, not U+0000.
    const literal = '{"text":"\\\\u0000"}';
    const res = await deliver(trigger.id, literal, signed('d-literal', literal));
    expect(res.statusCode).toBe(202);
  });

  it('does not parse a body before it is verified', async () => {
    const res = await deliver(trigger.id, '{not json', {
      'x-shipit-signature': sign('other', '{not json'),
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject(INVALID_SIGNATURE);
  });

  it('verifies the raw bytes whatever the content type says', async () => {
    for (const contentType of ['text/plain', 'application/octet-stream', 'text/yaml']) {
      const res = await deliver(trigger.id, BODY, {
        ...signed(`d-${contentType}`),
        'content-type': contentType,
      });
      expect(res.statusCode, contentType).toBe(202);
    }
  });

  it('refuses a body over the limit before reading it', async () => {
    const big = JSON.stringify({ pad: 'x'.repeat(65_537 - 10) });
    expect(Buffer.byteLength(big)).toBe(65_537);
    const res = await deliver(trigger.id, big, signed('d-big', big));
    expect(res.statusCode).toBe(413);
    expect(await runCount(trigger.id)).toBe(0);
  });

  it('refuses a delivery id over 200 characters', async () => {
    for (const delivery of ['x'.repeat(201), '']) {
      const res = await deliver(trigger.id, BODY, signed(delivery));
      expect([res.statusCode, res.json().error.code], `${delivery.length}`).toEqual([
        400,
        'INVALID_DELIVERY',
      ]);
    }
    expect(await runCount(trigger.id)).toBe(0);
    const longest = await deliver(trigger.id, BODY, signed('x'.repeat(200)));
    expect(longest.statusCode).toBe(202);
  });

  it('refuses a delivery id sent more than once', async () => {
    // A repeated header reaches the route as one joined value; only a real
    // HTTP request shows that it was sent twice.
    await server.listen({ port: 0, host: '127.0.0.1' });
    const { port } = server.server.address() as AddressInfo;
    const answer = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest(
        { host: '127.0.0.1', port, method: 'POST', path: `/api/triggers/${trigger.id}/webhook` },
        (res) => {
          let body = '';
          res.on('data', (chunk) => (body += chunk));
          res.on('end', () => resolve({ status: res.statusCode!, body }));
        },
      );
      req.on('error', reject);
      req.setHeader('content-type', 'application/json');
      req.setHeader('x-shipit-signature', sign(SECRET, BODY));
      req.setHeader('x-shipit-delivery', ['d-1', 'd-2']);
      req.end(BODY);
    });
    expect(answer.status).toBe(400);
    expect(JSON.parse(answer.body).error.code).toBe('INVALID_DELIVERY');
    expect(await runCount(trigger.id)).toBe(0);
  });

  it('answers 200 disabled for a trigger that is turned off', async () => {
    const off = await makeWebhook({ enabled: false });
    const res = await deliver(off.id, BODY, signed('d-1'));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ outcome: 'disabled' });
    expect(await runCount(off.id)).toBe(0);
  });

  it('answers 409 with the reason when the firing is skipped', async () => {
    await agents.archive(trigger.targetId, undefined, ACTOR);
    const res = await deliver(trigger.id, BODY, signed('d-1'));
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({
      error: { code: 'TRIGGER_SKIPPED', message: 'The agent no longer exists.' },
    });
  });

  it('answers 429 over the hourly limit and accepts the same delivery later', async () => {
    const limited = await createServer({
      config: makeTestConfig(),
      ...options(),
      triggerFirer: makeFirer({ maxRunsPerHour: 1 }),
    });
    expect((await deliver(trigger.id, BODY, signed('d-1'), limited)).statusCode).toBe(202);
    const over = await deliver(trigger.id, BODY, signed('d-2'), limited);
    expect(over.statusCode).toBe(429);
    expect(over.json()).toEqual({
      error: { code: 'RATE_LIMITED', message: 'More than 1 runs in an hour.' },
    });
    await database.db.query(
      `UPDATE trigger_firings SET fired_at = now() - interval '61 minutes'
        WHERE trigger_id = $1 AND dedupe_key = 'd-1'`,
      [trigger.id],
    );
    const later = await deliver(trigger.id, BODY, signed('d-2'), limited);
    await limited.close();
    expect(later.statusCode).toBe(202);
    expect(await runCount(trigger.id)).toBe(2);
  });

  it('answers 503 and frees the delivery id when the run cannot be queued', async () => {
    queue.failing = true;
    const res = await deliver(trigger.id, BODY, signed('d-1'));
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('QUEUE_UNAVAILABLE');
    expect(await runCount(trigger.id)).toBe(0);
    queue.failing = false;
    const retried = await deliver(trigger.id, BODY, signed('d-1'));
    expect(retried.statusCode).toBe(202);
    expect(queue.enqueued).toEqual([retried.json().runId]);
  });

  it('answers 503 without a platform key', async () => {
    status = NO_KEY;
    const keyless = await createServer({
      config: makeTestConfig(),
      ...options(),
      secretBox: null,
    });
    // The signature header's shape is still checked first.
    const unsigned = await deliver(trigger.id, BODY, {}, keyless);
    expect(unsigned.statusCode).toBe(401);
    for (const id of [trigger.id, UNKNOWN_ID]) {
      const res = await deliver(id, BODY, signed('d-1'), keyless);
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe('AI_UNAVAILABLE');
      expect(res.json().checks).toMatchObject([{ name: 'key', ok: false, detail: KEY_DETAIL }]);
    }
    await keyless.close();
    expect(await runCount(trigger.id)).toBe(0);
  });

  it('answers 503 when agents are unavailable, only after the signature is verified', async () => {
    status = NO_RUNNER;
    const bad = await deliver(trigger.id, BODY, { 'x-shipit-signature': sign('other', BODY) });
    expect(bad.statusCode).toBe(401);
    const res = await deliver(trigger.id, BODY, signed('d-1'));
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({
      error: { code: 'AI_UNAVAILABLE' },
      checks: [check('runner', false)],
    });
    // Without a firer (no Redis) the answer is the same, and also only after verifying.
    status = AVAILABLE;
    const { triggerFirer: _firer, ...withoutFirer } = options();
    const fireless = await createServer({ config: makeTestConfig(), ...withoutFirer });
    const forged = await deliver(
      trigger.id,
      BODY,
      { 'x-shipit-signature': sign('x', BODY) },
      fireless,
    );
    const verified = await deliver(trigger.id, BODY, signed('d-1'), fireless);
    await fireless.close();
    expect(forged.statusCode).toBe(401);
    expect([verified.statusCode, verified.json().error.code]).toEqual([503, 'AI_UNAVAILABLE']);
    expect(await runCount(trigger.id)).toBe(0);
  });

  /** Every line written to the server's log while `run` runs. */
  const captureLogs = async (
    on: FastifyInstance,
    run: () => Promise<void>,
  ): Promise<unknown[][]> => {
    const lines: unknown[][] = [];
    const methods = ['info', 'warn', 'error', 'debug', 'trace', 'fatal'] as const;
    const spies = methods.map((m) =>
      vi.spyOn(on.log, m).mockImplementation((...args: unknown[]) => {
        lines.push(args);
      }),
    );
    try {
      await run();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    return lines;
  };

  it('answers 503 and logs when the database fails before verification', async () => {
    const MARKED = '{"marker":"body-marker-503"}';
    const down = new TriggerStore(database.db);
    down.get = async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:5432');
    };
    const broken = await createServer({
      config: makeTestConfig(),
      ...options(),
      triggerStore: down,
    });
    const answers: Array<[number, string]> = [];
    const lines = await captureLogs(broken, async () => {
      // The same answer for every id: a database error tells nothing about which exist.
      for (const id of [trigger.id, UNKNOWN_ID]) {
        const res = await deliver(id, MARKED, signed('d-1', MARKED), broken);
        answers.push([res.statusCode, res.body]);
      }
    });
    await broken.close();
    expect(answers[0]![0]).toBe(503);
    expect(JSON.parse(answers[0]![1])).toMatchObject({
      error: { code: 'AI_UNAVAILABLE' },
      checks: [{ name: 'database', ok: false, detail: 'The database is not reachable.' }],
    });
    expect(answers[1]).toEqual(answers[0]);
    // One line per request, with the id and the message only: never the error object.
    expect(lines).toContainEqual([
      { triggerId: trigger.id, error: 'connect ECONNREFUSED 127.0.0.1:5432' },
      expect.any(String),
    ]);
    expect(lines).toContainEqual([
      { triggerId: UNKNOWN_ID, error: 'connect ECONNREFUSED 127.0.0.1:5432' },
      expect.any(String),
    ]);
    expect(lines.flat().some((arg) => arg instanceof Error)).toBe(false);
    // Fastify's own request lines are reduced by its serializers (see below).
    const written = lines.filter(
      ([first]) => !(first && typeof first === 'object' && ('req' in first || 'res' in first)),
    );
    expect(JSON.stringify(written)).not.toContain('body-marker-503');
    expect(await runCount(trigger.id)).toBe(0);
  });

  it('answers 503 and logs when the firing fails on the database', async () => {
    const failing = makeFirer();
    failing.fire = async () => {
      throw new Error('Connection terminated unexpectedly');
    };
    const broken = await createServer({
      config: makeTestConfig(),
      ...options(),
      triggerFirer: failing,
    });
    let res: Awaited<ReturnType<typeof deliver>> | undefined;
    const lines = await captureLogs(broken, async () => {
      res = await deliver(trigger.id, BODY, signed('d-1'), broken);
    });
    await broken.close();
    expect(res!.statusCode).toBe(503);
    expect(res!.json()).toMatchObject({
      error: { code: 'AI_UNAVAILABLE' },
      checks: [{ name: 'database', ok: false, detail: 'The database is not reachable.' }],
    });
    expect(lines).toContainEqual([
      { triggerId: trigger.id, error: 'Connection terminated unexpectedly' },
      expect.any(String),
    ]);
    expect(lines.flat().some((arg) => arg instanceof Error)).toBe(false);
  });

  it('logs neither the secret, the signature, the delivery id nor the body', async () => {
    const lines: unknown[][] = [];
    const methods = ['info', 'warn', 'error', 'debug', 'trace', 'fatal'] as const;
    const spies = methods.map((m) =>
      vi.spyOn(server.log, m).mockImplementation((...args: unknown[]) => {
        lines.push(args);
      }),
    );
    try {
      const body = '{"marker":"body-marker-4711"}';
      const signature = sign(SECRET, body);
      const res = await deliver(trigger.id, body, {
        'x-shipit-signature': signature,
        'x-shipit-delivery': 'delivery-marker-0815',
      });
      expect(res.statusCode).toBe(202);
      // Fastify's own request lines hand the logger the request and reply
      // objects; its req and res serializers keep only the method, url, host,
      // addresses and status. Every other line is checked as written.
      const written = lines.filter(
        ([first]) => !(first && typeof first === 'object' && ('req' in first || 'res' in first)),
      );
      expect(written.length).toBeGreaterThan(0);
      const logged = JSON.stringify(written);
      for (const secret of [
        SECRET,
        signature.slice(7),
        'delivery-marker-0815',
        'body-marker-4711',
      ]) {
        expect(logged).not.toContain(secret);
      }
      expect(lines).toContainEqual([
        { triggerId: trigger.id, outcome: 'started', runId: res.json().runId },
        expect.any(String),
      ]);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  // A wrong-shaped signature is refused by the handler at once: what matters
  // in these two tests is who answers, the handler (401) or a limiter (429).
  // Each uses a server of its own, so earlier requests have not been counted.
  const CHEAP = { 'x-shipit-signature': 'sha256=zz' };
  // Whichever limiter refuses, the answer is the house 429; only the
  // per-trigger one names its code (the global limiter's is unchanged).
  const expectHouse429 = (res: Awaited<ReturnType<typeof deliver>>, code: string) => {
    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toMatch(/^\d+$/);
    expect(res.json()).toEqual({
      error: {
        code,
        message: expect.stringMatching(/^Rate limit exceeded, retry in /),
      },
    });
  };

  it('limits one trigger to 120 requests a minute without slowing another', async () => {
    const fresh = await createServer({ config: makeTestConfig(), ...options() });
    const other = await makeWebhook();
    for (let i = 0; i < 120; i++) {
      const res = await deliver(trigger.id, BODY, CHEAP, fresh);
      expect(res.statusCode, `request ${i + 1}`).toBe(401);
    }
    expectHouse429(await deliver(trigger.id, BODY, CHEAP, fresh), 'TOO_MANY_REQUESTS');
    // The same trigger in other letters is the same trigger.
    expect((await deliver(trigger.id.toUpperCase(), BODY, CHEAP, fresh)).statusCode).toBe(429);
    expect((await deliver(other.id, BODY, CHEAP, fresh)).statusCode).toBe(401);
    await fresh.close();
  });

  it('names the per-trigger limit in its 429', async () => {
    const fresh = await createServer({ config: makeTestConfig(), ...options() });
    for (let i = 0; i < 120; i++) await deliver(trigger.id, BODY, CHEAP, fresh);
    const res = await deliver(trigger.id, BODY, CHEAP, fresh);
    await fresh.close();
    expect(res.statusCode).toBe(429);
    expect(res.json().error.code).toBe('TOO_MANY_REQUESTS');
  });

  it('still limits one address across many trigger ids', async () => {
    const fresh = await createServer({ config: makeTestConfig(), ...options() });
    const fromElsewhere = (id: string) =>
      fresh.inject({
        method: 'POST',
        url: `/api/triggers/${id}/webhook`,
        headers: CHEAP,
        payload: BODY,
        remoteAddress: '192.0.2.7',
      });
    // One request per trigger id: no trigger comes near its own limit.
    for (let i = 0; i < RATE_LIMIT_PER_ADDRESS_MAX; i++) {
      const res = await deliver(randomUUID(), BODY, CHEAP, fresh);
      expect(res.statusCode, `request ${i + 1}`).toBe(401);
    }
    expectHouse429(await deliver(randomUUID(), BODY, CHEAP, fresh), 'INTERNAL_ERROR');
    expect((await deliver(trigger.id, BODY, CHEAP, fresh)).statusCode).toBe(429);
    // Another address is not slowed.
    expect((await fromElsewhere(trigger.id)).statusCode).toBe(401);
    await fresh.close();
  });

  describe('with sign-in on', () => {
    let guarded: FastifyInstance;

    beforeAll(async () => {
      process.env.SHIPIT_SESSION_SECRET = SIGNING_SECRET;
      guarded = await createServer({
        config: authConfig(),
        redis: new RedisMock() as unknown as Redis,
        resolved: makeTestResolved(),
        oidcProvider: stubOidc,
        ...options(),
      });
      await guarded.ready();
    });
    afterAll(async () => {
      await guarded.close();
      delete process.env.SHIPIT_SESSION_SECRET;
    });

    it('is reachable with no session when sign-in is on', async () => {
      const res = await deliver(trigger.id, BODY, signed('d-1'), guarded);
      expect(res.statusCode).toBe(202);
      expect(await runs.get(res.json().runId)).toMatchObject({ triggerId: trigger.id });
    });
  });
});
