// The finished-run sweep against a real Postgres: the real trigger store and
// firer, with a queue that records what it is given and can be told to fail.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import {
  AgentStore,
  RunStore,
  TriggerFirer,
  TriggerStore,
  type CreateRunInput,
  type FireRequest,
} from '@shipit-ai/agents';
import {
  createMigratedTestDatabase,
  DATABASE_TEST_URL,
  type TestDatabase,
} from '@shipit-ai/agents/testing';
import { userMessage } from '../model/messages.js';
import { RunCompletedSweep } from '../triggers/run-completed-sweep.js';
import { MODEL, definition } from './helpers/loop-fixtures.js';

const actor = 'admin@example.com';

class RecordingQueue {
  readonly enqueued: string[] = [];
  down = false;

  async enqueue(runId: string): Promise<void> {
    if (this.down) throw new Error('Redis is down');
    this.enqueued.push(runId);
  }
}

type Outcome =
  | { status: 'succeeded'; output: unknown }
  | { status: 'failed'; error: { code: 'INTERNAL'; message: string } }
  | { status: 'cancelled' };

describe.skipIf(!DATABASE_TEST_URL)('RunCompletedSweep — Postgres integration', () => {
  let database: TestDatabase;
  let runs: RunStore;
  let triggers: TriggerStore;
  let firer: TriggerFirer;
  let queue: RecordingQueue;
  let agentA: string;
  let agentB: string;
  let logged: string[];
  let sweep: RunCompletedSweep;

  beforeAll(async () => {
    database = await createMigratedTestDatabase();
    runs = new RunStore(database.db);
    triggers = new TriggerStore(database.db);
    const agents = new AgentStore(database.db);
    const published = async (slug: string) => {
      const agent = await agents.create({ slug, name: slug, definition: definition(), actor });
      await agents.publish(agent.id, undefined, 'v1', actor);
      return agent.id;
    };
    agentA = await published('finder');
    agentB = await published('reporter');
  });

  afterAll(async () => {
    await database.drop();
  });

  beforeEach(async () => {
    await database.db.query('DELETE FROM triggers');
    await database.db.query('DELETE FROM runs');
    queue = new RecordingQueue();
    logged = [];
    firer = new TriggerFirer({
      db: database.db,
      queue,
      models: [MODEL],
      maxRunsPerHour: 60,
      maxChainDepth: 10,
      log: () => {},
    });
    sweep = build();
  });

  afterEach(() => {
    sweep.stop();
  });

  function build(extra: Partial<ConstructorParameters<typeof RunCompletedSweep>[0]> = {}) {
    return new RunCompletedSweep({
      triggers,
      runs,
      firer,
      log: (message) => logged.push(message),
      ...extra,
    });
  }

  /** B follows A. */
  const follow = (on: 'succeeded' | 'failed' | 'any' = 'succeeded', inputTemplate?: string) =>
    triggers.create({
      targetId: agentB,
      trigger: {
        kind: 'run_completed',
        config: { sourceKind: 'agent', sourceId: agentA, on },
        inputTemplate: inputTemplate ?? null,
        writePolicy: 'as_granted',
        enabled: true,
      },
      secretEnc: null,
      actor,
    });

  const finishedRunOf = async (
    agentId: string,
    status: Outcome['status'],
    output: unknown = { text: 'done' },
    extra: Partial<CreateRunInput> = {},
  ) => {
    const run = await runs.create({
      agentId,
      agentVersion: 1,
      definition: definition(),
      triggerKind: 'manual',
      triggeredBy: actor,
      mode: 'task',
      input: { text: 'go' },
      messages: [userMessage('go')],
      ...extra,
    });
    const outcome: Outcome =
      status === 'succeeded'
        ? { status, output }
        : status === 'failed'
          ? { status, error: { code: 'INTERNAL', message: 'it broke' } }
          : { status };
    return (await runs.finish(run.id, outcome))!;
  };

  const runsOfB = async () => (await runs.list({ agentId: agentB })).items;

  it('starts B when a run of A succeeds', async () => {
    await follow();
    const a = await finishedRunOf(agentA, 'succeeded', { text: 'A found 3 services' });

    await sweep.sweep();

    const [b] = await runsOfB();
    expect(b).toMatchObject({
      triggerKind: 'run_completed',
      sourceRunId: a.id,
      chainDepth: 1,
      input: { text: 'A found 3 services' },
    });
    expect(queue.enqueued).toEqual([b!.id]);
    expect(logged).toEqual([]);
  });

  it('starts B once however often it sweeps', async () => {
    await follow();
    await finishedRunOf(agentA, 'succeeded');

    await sweep.sweep();
    await sweep.sweep();
    await build().sweep();

    expect(await runsOfB()).toHaveLength(1);
    expect(queue.enqueued).toHaveLength(1);
  });

  it('chains a run that finished before the sweep started', async () => {
    await follow();
    const a = await finishedRunOf(agentA, 'succeeded');

    sweep = build({ everyMs: 60_000 });
    sweep.start();
    // The timer is a minute away, so only start() itself can have done this.
    await sweep.settled();

    expect(await runsOfB()).toEqual([expect.objectContaining({ sourceRunId: a.id })]);
  });

  it('does not start B for a cancelled, a draft or a chat run of A', async () => {
    await follow('any');
    await finishedRunOf(agentA, 'cancelled');
    await finishedRunOf(agentA, 'succeeded', { text: 'draft' }, { agentVersion: null });
    await finishedRunOf(agentA, 'succeeded', { text: 'chat' }, { mode: 'chat' });

    await sweep.sweep();

    expect(await runsOfB()).toEqual([]);
    expect(logged).toEqual([]);
  });

  it('follows on: failed', async () => {
    await follow('failed', 'A {{ run.status }} ({{ run.error.message }})');
    await finishedRunOf(agentA, 'succeeded');
    const bad = await finishedRunOf(agentA, 'failed');

    await sweep.sweep();

    expect(await runsOfB()).toEqual([
      expect.objectContaining({ sourceRunId: bad.id, input: { text: 'A failed (it broke)' } }),
    ]);
  });

  it('leaves a pair due when the run cannot be queued, and starts it on the next sweep', async () => {
    const trigger = await follow();
    const a = await finishedRunOf(agentA, 'succeeded');
    queue.down = true;

    await sweep.sweep();
    await sweep.sweep();

    expect(await runsOfB()).toEqual([]);
    expect(await triggers.dueRunCompletions(100)).toEqual([{ triggerId: trigger.id, runId: a.id }]);
    const line = `run-completed trigger ${trigger.id}, run ${a.id}: queue_unavailable`;
    expect(logged).toEqual([line, line]);

    queue.down = false;
    await sweep.sweep();

    const started = await runsOfB();
    expect(started).toEqual([expect.objectContaining({ status: 'queued', sourceRunId: a.id })]);
    expect(queue.enqueued).toEqual([started[0]!.id]);
    expect(await triggers.dueRunCompletions(100)).toEqual([]);
  });

  it('says why a firing started nothing', async () => {
    const trigger = await follow('succeeded', '   ');
    const a = await finishedRunOf(agentA, 'succeeded');

    await sweep.sweep();

    expect(logged).toEqual([
      `run-completed trigger ${trigger.id}, run ${a.id}: skipped (The input is empty.)`,
    ]);
  });

  it('fires the other pairs when one throws', async () => {
    const trigger = await follow();
    const first = await finishedRunOf(agentA, 'succeeded');
    const second = await finishedRunOf(agentA, 'succeeded');
    sweep = build({
      firer: {
        fire: (request: FireRequest) =>
          request.sourceRunId === first.id
            ? Promise.reject(new Error('the row was locked'))
            : firer.fire(request),
      },
    });

    await expect(sweep.sweep()).resolves.toBeUndefined();

    expect(await runsOfB()).toEqual([expect.objectContaining({ sourceRunId: second.id })]);
    expect(logged).toEqual([
      `run-completed trigger ${trigger.id}, run ${first.id}: failed: the row was locked`,
    ]);
  });

  it('skips a run that no longer exists', async () => {
    const fired: FireRequest[] = [];
    sweep = build({
      triggers: { dueRunCompletions: async () => [{ triggerId: 't', runId: 'gone' }] },
      runs: { get: async () => null },
      firer: {
        fire: async (request: FireRequest) => {
          fired.push(request);
          return { outcome: 'duplicate' };
        },
      },
    });

    await sweep.sweep();

    expect(fired).toEqual([]);
    expect(logged).toEqual(['run-completed trigger t, run gone: the run no longer exists']);
  });

  it('logs one line when the due pairs cannot be read', async () => {
    sweep = build({
      triggers: {
        dueRunCompletions: async () => {
          throw new Error('Postgres is down');
        },
      },
    });

    await expect(sweep.sweep()).resolves.toBeUndefined();
    expect(logged).toEqual(['run-completed sweep failed: Postgres is down']);
  });

  it('runs once more when asked during a sweep', async () => {
    let reads = 0;
    let reading = 0;
    let most = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    sweep = build({
      triggers: {
        dueRunCompletions: async (limit: number) => {
          expect(limit).toBe(100);
          reads += 1;
          reading += 1;
          most = Math.max(most, reading);
          await gate;
          reading -= 1;
          return [];
        },
      },
    });

    const asked = [sweep.sweep(), sweep.sweep(), sweep.sweep()];
    release();
    await Promise.all(asked);

    expect(reads).toBe(2);
    expect(most).toBe(1);
  });

  it('stops firing pairs once stopped', async () => {
    await follow();
    for (let i = 0; i < 3; i++) await finishedRunOf(agentA, 'succeeded');
    const due = await triggers.dueRunCompletions(100);
    expect(due).toHaveLength(3);
    const fired: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let started!: () => void;
    const firstStarted = new Promise<void>((resolve) => (started = resolve));
    sweep = build({
      firer: {
        fire: async (request: FireRequest) => {
          fired.push(request.sourceRunId!);
          started();
          await gate;
          return { outcome: 'duplicate' };
        },
      },
    });

    const sweeping = sweep.sweep();
    await firstStarted;
    sweep.stop();
    release();
    await sweeping;

    // The pair in flight finishes; the other two wait for the next runner.
    expect(fired).toEqual([due[0]!.runId]);
  });

  it('sweeps on its timer until stopped, and lets a sweep in flight finish', async () => {
    let reads = 0;
    let finished = 0;
    sweep = build({
      everyMs: 10,
      triggers: {
        dueRunCompletions: async () => {
          reads += 1;
          await new Promise((resolve) => setTimeout(resolve, 30));
          finished += 1;
          return [];
        },
      },
    });

    sweep.start();
    await new Promise((resolve) => setTimeout(resolve, 100));
    sweep.stop();
    await sweep.settled();
    const after = reads;

    expect(after).toBeGreaterThanOrEqual(2);
    expect(finished).toBe(after);
    await sweep.sweep();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(reads).toBe(after);
  });
});
