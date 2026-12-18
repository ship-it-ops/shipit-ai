import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { AgentStore } from '../agent-store.js';
import type { AgentDefinition } from '../definition.js';
import { runMigrations } from '../migrate.js';
import { RunStore, type CreateRunInput, type RunStatus } from '../run-store.js';
import {
  TriggerNotFoundError,
  TriggerStore,
  TriggerVersionConflictError,
  type FiringOutcome,
} from '../trigger-store.js';
import type { TriggerDraft } from '../trigger.js';
import {
  createTestDatabase,
  DATABASE_TEST_URL,
  MIGRATIONS_DIR,
  type TestDatabase,
} from './test-db.js';

const definition: AgentDefinition = {
  instructions: 'Answer questions about service ownership.',
  model: 'gemini',
  limits: { maxSteps: 10, maxTokens: 100_000, timeoutSeconds: 300, dailyTokens: 1_000_000 },
  grants: { services: { graph: { read: 'allow', write: 'off', delete: 'off' } }, tools: {} },
  output: { schema: null },
};

const actor = 'admin@example.com';

const scheduleDraft: TriggerDraft = {
  kind: 'schedule',
  config: { cron: '0 9 * * 1', timezone: 'Europe/Berlin' },
  inputTemplate: 'Weekly check at {{ firedAt }}',
  writePolicy: 'as_granted',
  enabled: true,
};

const webhookDraft: TriggerDraft = {
  kind: 'webhook',
  config: {},
  inputTemplate: null,
  writePolicy: 'always_ask',
  enabled: true,
};

describe.skipIf(!DATABASE_TEST_URL)('TriggerStore — Postgres integration', () => {
  let database: TestDatabase;
  let store: TriggerStore;
  let runs: RunStore;
  let targetId: string;
  let otherAgentId: string;

  beforeAll(async () => {
    database = await createTestDatabase();
    await runMigrations({ db: database.db, dir: MIGRATIONS_DIR });
    store = new TriggerStore(database.db);
    runs = new RunStore(database.db);
    const agents = new AgentStore(database.db);
    const make = async (slug: string) =>
      (await agents.create({ slug, name: slug, definition, actor })).id;
    targetId = await make('owners');
    otherAgentId = await make('reporter');
  });

  afterAll(async () => {
    await database.drop();
  });

  beforeEach(async () => {
    await database.db.query('DELETE FROM triggers');
    await database.db.query('DELETE FROM runs');
  });

  const create = (trigger: TriggerDraft = scheduleDraft, target: string = targetId) =>
    store.create({
      targetId: target,
      trigger,
      secretEnc: trigger.kind === 'webhook' ? Buffer.from('sealed') : null,
      actor,
    });

  const insertFiring = (
    triggerId: string,
    dedupeKey: string,
    outcome: FiringOutcome = 'started',
    extra: { runId?: string; firedAt?: string; detail?: string } = {},
  ) =>
    database.db.query(
      `INSERT INTO trigger_firings (trigger_id, dedupe_key, run_id, outcome, detail, fired_at)
       VALUES ($1, $2, $3, $4, $5, COALESCE($6::timestamptz, now()))`,
      [
        triggerId,
        dedupeKey,
        extra.runId ?? null,
        outcome,
        extra.detail ?? '',
        extra.firedAt ?? null,
      ],
    );

  const makeRun = async (extra: Partial<CreateRunInput> = {}) =>
    runs.create({
      agentId: targetId,
      agentVersion: 1,
      definition,
      triggerKind: 'manual',
      triggeredBy: actor,
      mode: 'task',
      input: { text: 'go' },
      messages: [{ role: 'user', content: 'go' }],
      ...extra,
    });

  /** A run of the source agent that has ended with `status`, `secondsAgo` in the past. */
  const finishedRun = async (
    status: RunStatus = 'succeeded',
    extra: Partial<CreateRunInput> = {},
    secondsAgo = 0,
  ) => {
    const run = await makeRun(extra);
    await database.db.query(
      `UPDATE runs SET status = $2, finished_at = now() - make_interval(secs => $3) WHERE id = $1`,
      [run.id, status, secondsAgo],
    );
    return run.id;
  };

  it('stores a schedule trigger and reads it back', async () => {
    const created = await create();
    expect(created).toMatchObject({
      targetKind: 'agent',
      targetId,
      kind: 'schedule',
      config: { cron: '0 9 * * 1', timezone: 'Europe/Berlin' },
      inputTemplate: 'Weekly check at {{ firedAt }}',
      writePolicy: 'as_granted',
      enabled: true,
      hasSecret: false,
      revision: 1,
      createdBy: actor,
      updatedBy: actor,
    });
    expect(new Date(created.createdAt).toISOString()).toBe(created.createdAt);
    expect(await store.get(created.id)).toEqual(created);
    expect(await store.sealedSecret(created.id)).toBeNull();
  });

  it('keeps a webhook secret out of every record', async () => {
    const t = await create(webhookDraft);
    expect(t.hasSecret).toBe(true);
    const rotated = await store.setSecret(t.id, t.revision, Buffer.from('resealed'), 'b@x.com');
    expect(rotated).toMatchObject({ hasSecret: true, revision: 2, updatedBy: 'b@x.com' });

    const records = [
      t,
      rotated,
      await store.get(t.id),
      await store.listForTarget(targetId),
      await store.listEnabled('webhook'),
      await store.update(t.id, undefined, { enabled: true }, actor),
    ];
    const json = JSON.stringify(records);
    expect(json).not.toMatch(/secretEnc|secret_enc/);
    for (const secret of ['sealed', 'resealed']) {
      expect(json).not.toContain(Buffer.from(secret).toString('base64'));
    }
    expect(json).not.toContain(JSON.stringify(Buffer.from('resealed')));
    expect((await store.sealedSecret(t.id))!.toString()).toBe('resealed');
  });

  it('refuses a stale revision and says what the server holds', async () => {
    const t = await create(webhookDraft);
    const updated = await store.update(
      t.id,
      1,
      { inputTemplate: 'x', writePolicy: 'as_granted', enabled: false },
      'b@x.com',
    );
    expect(updated).toMatchObject({
      revision: 2,
      inputTemplate: 'x',
      writePolicy: 'as_granted',
      enabled: false,
      updatedBy: 'b@x.com',
    });

    for (const stale of [
      () => store.update(t.id, 1, { enabled: true }, actor),
      () => store.setSecret(t.id, 1, Buffer.from('other'), actor),
      () => store.delete(t.id, 1),
    ]) {
      const err = await stale().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TriggerVersionConflictError);
      expect(err).toMatchObject({ code: 'VERSION_CONFLICT', serverRevision: 2 });
    }
    expect(await store.get(t.id)).toEqual(updated);
    expect((await store.sealedSecret(t.id))!.toString()).toBe('sealed');
  });

  it('forces a write that carries no revision', async () => {
    const t = await create();
    await store.update(t.id, 1, { config: { cron: '0 8 * * *', timezone: 'UTC' } }, actor);
    const forced = await store.update(t.id, undefined, { inputTemplate: null }, actor);
    expect(forced).toMatchObject({
      revision: 3,
      inputTemplate: null,
      config: { cron: '0 8 * * *', timezone: 'UTC' },
    });
    await store.delete(t.id, undefined);
    expect(await store.get(t.id)).toBeNull();
  });

  it('treats a malformed id as not found', async () => {
    for (const id of ['nope', randomUUID()]) {
      expect(await store.get(id)).toBeNull();
      expect(await store.sealedSecret(id)).toBeNull();
      await expect(store.update(id, undefined, { enabled: false }, actor)).rejects.toThrow(
        TriggerNotFoundError,
      );
      await expect(store.setSecret(id, 1, Buffer.from('s'), actor)).rejects.toThrow(
        TriggerNotFoundError,
      );
      await expect(store.delete(id, 1)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
    expect(await store.listForTarget('nope')).toEqual([]);
    expect(await store.disableForTarget('nope', actor)).toEqual([]);
  });

  it('lists only enabled triggers of the kind asked for', async () => {
    const first = await create();
    await create({ ...scheduleDraft, enabled: false });
    await create(webhookDraft);
    const second = await create(scheduleDraft, otherAgentId);
    expect((await store.listEnabled('schedule')).map((t) => t.id)).toEqual([first.id, second.id]);
    expect(await store.listEnabled('run_completed')).toEqual([]);
  });

  it('shows each trigger with its most recent firing', async () => {
    const fired = await create();
    const quiet = await create(webhookDraft);
    await create(scheduleDraft, otherAgentId);
    const runId = (await makeRun()).id;
    // The later firing is inserted first, so insertion order cannot pass for recency.
    await insertFiring(fired.id, 'later', 'started', {
      runId,
      detail: 'ok',
      firedAt: '2026-02-02T00:00:00.000Z',
    });
    await insertFiring(fired.id, 'earlier', 'skipped', { firedAt: '2026-01-01T00:00:00.000Z' });

    const listed = await store.listForTarget(targetId);
    expect(listed.map((t) => t.id)).toEqual([quiet.id, fired.id]);
    expect(listed[0]!.lastFiring).toBeNull();
    expect(listed[1]).toEqual({
      ...fired,
      lastFiring: {
        triggerId: fired.id,
        dedupeKey: 'later',
        runId,
        outcome: 'started',
        detail: 'ok',
        firedAt: '2026-02-02T00:00:00.000Z',
      },
    });
  });

  it('deletes a trigger and its firings, and leaves its runs', async () => {
    const t = await create();
    const runId = (await makeRun({ triggerId: t.id, triggerKind: 'schedule' })).id;
    await insertFiring(t.id, 'k', 'started', { runId });

    await store.delete(t.id, 1);

    expect(await store.get(t.id)).toBeNull();
    const firings = await database.db.query('SELECT 1 FROM trigger_firings');
    expect(firings.rows).toHaveLength(0);
    expect(await runs.get(runId)).toMatchObject({ id: runId, triggerId: t.id });
  });

  it('turns off every trigger of a target and bumps each revision', async () => {
    const schedule = await create();
    const webhook = await create(webhookDraft);
    const alreadyOff = await create({ ...scheduleDraft, enabled: false });
    const elsewhere = await create(scheduleDraft, otherAgentId);

    expect(await store.disableForTarget(targetId, 'b@x.com')).toEqual(['schedule', 'webhook']);

    for (const id of [schedule.id, webhook.id]) {
      const after = (await store.get(id))!;
      expect(after).toMatchObject({ enabled: false, revision: 2, updatedBy: 'b@x.com' });
      expect(Date.parse(after.updatedAt)).toBeGreaterThanOrEqual(Date.parse(after.createdAt));
    }
    expect(await store.get(alreadyOff.id)).toEqual(alreadyOff);
    expect(await store.get(elsewhere.id)).toEqual(elsewhere);
    expect(await store.disableForTarget(targetId, 'b@x.com')).toEqual([]);
  });

  describe('dueRunCompletions', () => {
    const chain = (on: 'succeeded' | 'failed' | 'any' = 'succeeded', enabled = true) =>
      create(
        {
          kind: 'run_completed',
          config: { sourceKind: 'agent', sourceId: targetId, on },
          inputTemplate: null,
          writePolicy: 'as_granted',
          enabled,
        },
        otherAgentId,
      );

    const dueFor = async (triggerId: string) =>
      (await store.dueRunCompletions(100))
        .filter((due) => due.triggerId === triggerId)
        .map((due) => due.runId);

    it('returns a finished task run of the source agent', async () => {
      const t = await chain();
      const first = await finishedRun('succeeded');
      const second = await finishedRun('succeeded');
      await finishedRun('succeeded', { agentId: otherAgentId });
      await makeRun(); // still queued

      expect(await store.dueRunCompletions(100)).toEqual([
        { triggerId: t.id, runId: first },
        { triggerId: t.id, runId: second },
      ]);
      expect(await store.dueRunCompletions(1)).toEqual([{ triggerId: t.id, runId: first }]);
    });

    it('honours on: failed returns failed runs only; any returns both; cancelled never', async () => {
      const succeeded = await chain('succeeded');
      const failed = await chain('failed');
      const any = await chain('any');
      const ok = await finishedRun('succeeded');
      const bad = await finishedRun('failed');
      await finishedRun('cancelled');

      expect(await dueFor(succeeded.id)).toEqual([ok]);
      expect(await dueFor(failed.id)).toEqual([bad]);
      expect(await dueFor(any.id)).toEqual([ok, bad]);
    });

    it('leaves out draft runs and chat runs', async () => {
      await chain('any');
      await finishedRun('succeeded', { agentVersion: null });
      await finishedRun('succeeded', { mode: 'chat' });
      expect(await store.dueRunCompletions(100)).toEqual([]);
    });

    it('leaves out runs that finished before the trigger last changed', async () => {
      const t = await chain();
      // Older than the trigger.
      await finishedRun('succeeded', {}, 60);
      expect(await dueFor(t.id)).toEqual([]);

      // Newer than the trigger's last change, until the trigger changes again.
      await database.db.query(
        `UPDATE triggers SET updated_at = now() - interval '2 days' WHERE id = $1`,
        [t.id],
      );
      const recent = await finishedRun('succeeded');
      // After the trigger's last change, but more than a day old.
      await finishedRun('succeeded', {}, 25 * 60 * 60);
      expect((await dueFor(t.id)).at(-1)).toBe(recent);
      expect(await dueFor(t.id)).toHaveLength(2);

      await store.update(t.id, undefined, { enabled: true }, actor);
      expect(await dueFor(t.id)).toEqual([]);
    });

    it('leaves out a run the trigger already has a firing for, whatever its outcome', async () => {
      const t = await chain();
      const other = await chain();
      const outcomes: FiringOutcome[] = ['started', 'rate_limited', 'loop_blocked', 'skipped'];
      const ids: string[] = [];
      for (const outcome of outcomes) {
        const runId = await finishedRun();
        await insertFiring(t.id, runId, outcome);
        ids.push(runId);
      }
      expect(await dueFor(t.id)).toEqual([]);
      expect(await dueFor(other.id)).toEqual(ids);
    });

    it('leaves out a disabled trigger', async () => {
      await chain('succeeded', false);
      await finishedRun();
      expect(await store.dueRunCompletions(100)).toEqual([]);
    });
  });
});
