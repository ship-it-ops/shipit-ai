// Schedules against a real Redis: BullMQ's job schedulers, the worker that
// fires a trigger for each scheduled job, and the change channel. Each test has
// a queue of its own and removes everything it put in Redis before closing.
import { describe, it, expect, afterEach } from 'vitest';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import {
  parseRedisUrl,
  schedulerIdFor,
  setUpBeforeClose,
  TRIGGERS_CHANGED_CHANNEL,
  type FireRequest,
  type FireResult,
  type ScheduleJob,
  type TriggerRecord,
} from '@shipit-ai/agents';
import { startRedisWithSlowSetup } from '@shipit-ai/agents/testing';
import { ScheduleReconciler } from '../triggers/schedule-reconciler.js';
import { bullmqSchedulers, Schedules } from '../triggers/schedules.js';
import { scheduleTrigger } from './helpers/trigger-fixtures.js';

const REDIS_URL = process.env.REDIS_TEST_URL;

/** Polls until `done`, and fails with the last value well inside the 5-second test timeout. */
async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, ms = 3_000) {
  const until = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > until) {
      throw new Error(`waitFor timed out after ${ms} ms; last value ${JSON.stringify(value)}`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Answers each firing with the next queued result, then with 'started'. */
class RecordingFirer {
  readonly calls: FireRequest[] = [];
  readonly answers: FireResult[] = [];

  async fire(request: FireRequest): Promise<FireResult> {
    this.calls.push(request);
    return this.answers.shift() ?? { outcome: 'started', runId: `run-${this.calls.length}` };
  }
}

describe.skipIf(!REDIS_URL)('Schedules — Redis', () => {
  let queueName: string;
  let queue: Queue<ScheduleJob> | undefined;
  let schedules: Schedules | undefined;
  let enabled: TriggerRecord[];
  // What the trigger store answers; a test may replace it.
  let listEnabled: () => Promise<TriggerRecord[]>;
  let firer: RecordingFirer;
  let logged: string[];

  function build(opts: { reconcileEveryMs?: number } = {}): Schedules {
    // A queue of its own per test, so runs against the same database never meet.
    queueName = `shipit-agent-schedules-test-${randomBytes(4).toString('hex')}`;
    queue = new Queue<ScheduleJob>(queueName, { connection: parseRedisUrl(REDIS_URL!) });
    queue.on('error', (err: Error) => logged.push(`test queue error: ${err.message}`));
    enabled = [];
    listEnabled = async () => enabled;
    firer = new RecordingFirer();
    logged = [];
    schedules = new Schedules({
      redisUrl: REDIS_URL!,
      triggers: { listEnabled: () => listEnabled() },
      firer,
      queueName,
      log: (message) => logged.push(message),
      ...opts,
    });
    return schedules;
  }

  afterEach(async () => {
    await schedules?.close();
    schedules = undefined;
    if (queue) {
      // Schedulers, their jobs and every other key of this queue.
      await queue.obliterate({ force: true });
      await setUpBeforeClose(queue);
      await queue.close();
      queue = undefined;
    }
  });

  it('keeps BullMQ’s schedulers in step with the triggers', async () => {
    const schedules = build();
    const trigger = scheduleTrigger('0 9 * * 1', 'Europe/Berlin');
    enabled = [trigger];
    // Not ours: a reconcile must never touch it.
    await queue!.upsertJobScheduler('knowledge-reconcile', { pattern: '0 3 * * *' });

    await schedules.reconcile();

    const ours = (await queue!.getJobSchedulers()).filter((s) => s.key !== 'knowledge-reconcile');
    expect(ours).toHaveLength(1);
    // BullMQ 5.79 reports the id given to upsertJobScheduler as `key`.
    expect(ours[0]).toMatchObject({
      key: schedulerIdFor(trigger.id),
      name: 'fire',
      pattern: '0 9 * * 1',
      tz: 'Europe/Berlin',
      template: {
        data: { triggerId: trigger.id },
        opts: { attempts: 3, backoff: { type: 'exponential', delay: 5_000 } },
      },
    });

    enabled = [];
    await schedules.reconcile();

    expect((await queue!.getJobSchedulers()).map((s) => s.key)).toEqual(['knowledge-reconcile']);
    expect(logged).toEqual([]);
  });

  // A re-upsert of an unchanged scheduler would move its next run, so a second
  // pass must find nothing to do: BullMQ has to report back what it was given.
  it.each([
    ['0 9 * * 1', 'Europe/Berlin'],
    ['*/15 9-17 * * 1-5', 'America/New_York'],
    ['30 2 1 * *', 'UTC'],
  ])('leaves an unchanged schedule alone when it reconciles again: %s %s', async (cron, tz) => {
    build();
    const trigger = scheduleTrigger(cron, tz);
    const port = bullmqSchedulers(queue!);
    const reconciler = new ScheduleReconciler({
      triggers: { listEnabled: async () => [trigger] },
      scheduler: port,
      log: (message) => logged.push(message),
    });

    expect(await reconciler.reconcile()).toEqual({ upserted: 1, removed: 0, failed: 0 });
    expect(await port.list()).toEqual([{ id: schedulerIdFor(trigger.id), cron, timezone: tz }]);
    expect(await reconciler.reconcile()).toEqual({ upserted: 0, removed: 0, failed: 0 });
    expect(logged).toEqual([]);
  });

  it('fires the trigger when a scheduled job runs, keyed by the job', async () => {
    build();
    const before = Date.now();

    const job = await queue!.add('fire', { triggerId: 'trigger-a' });

    await waitFor(
      async () => firer.calls.length,
      (n) => n === 1,
    );
    expect(firer.calls[0]).toEqual({
      triggerId: 'trigger-a',
      dedupeKey: job.id,
      state: { schedule: { firedAt: expect.any(String) } },
    });
    const firedAt = (firer.calls[0]!.state.schedule as { firedAt: string }).firedAt;
    expect(new Date(firedAt).toISOString()).toBe(firedAt);
    expect(Date.parse(firedAt)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(firedAt)).toBeLessThanOrEqual(Date.now());
  });

  it('gives the time the schedule was due, not when the job ran', async () => {
    build();
    // As a scheduler makes its jobs: added some time before the tick, delayed until it.
    // This tick is a minute past, so the job runs at once, well after it was due.
    const due = Date.now() - 60_000;

    await queue!.add('fire', { triggerId: 'trigger-d' }, { timestamp: due - 5_000, delay: 5_000 });

    await waitFor(
      async () => firer.calls.length,
      (n) => n === 1,
    );
    expect(firer.calls[0]!.state).toEqual({ schedule: { firedAt: new Date(due).toISOString() } });
  });

  it('retries a job whose run could not be queued', async () => {
    build();
    firer.answers.push({ outcome: 'queue_unavailable' });

    // The scheduler's own jobs back off from 5 s; this one is quicker.
    const job = await queue!.add(
      'fire',
      { triggerId: 'trigger-b' },
      { attempts: 2, backoff: { type: 'fixed', delay: 10 } },
    );

    const state = await waitFor(
      async () => (await queue!.getJob(job.id!))?.getState(),
      (s) => s === 'completed',
    );
    expect(state).toBe('completed');
    expect(firer.calls.map((c) => [c.triggerId, c.dedupeKey])).toEqual([
      ['trigger-b', job.id],
      ['trigger-b', job.id],
    ]);
  });

  it('returns for a firing that starts nothing, and says why', async () => {
    build();
    firer.answers.push({ outcome: 'skipped', detail: 'The agent is turned off.' });

    const job = await queue!.add('fire', { triggerId: 'trigger-c' }, { attempts: 2 });

    await waitFor(
      async () => (await queue!.getJob(job.id!))?.getState(),
      (s) => s === 'completed',
    );
    expect(firer.calls).toHaveLength(1);
    expect(logged).toEqual(['schedule trigger trigger-c: skipped (The agent is turned off.)']);
  });

  it('reconciles when the change channel says so', async () => {
    const schedules = build();
    await schedules.start();
    const trigger = scheduleTrigger('*/5 * * * *', 'UTC');
    enabled = [trigger];

    const publisher = new Redis(REDIS_URL!, { maxRetriesPerRequest: null });
    try {
      await publisher.publish(TRIGGERS_CHANGED_CHANNEL, '1');
    } finally {
      await publisher.quit();
    }

    // The timer is a minute away, so only the message can have done this.
    await waitFor(
      async () => (await queue!.getJobSchedulers()).map((s) => s.key),
      (keys) => keys.includes(schedulerIdFor(trigger.id)),
    );
  });

  it('reconciles on its timer', async () => {
    const schedules = build({ reconcileEveryMs: 50 });
    await schedules.start();
    const trigger = scheduleTrigger('0 6 * * *', 'UTC');
    enabled = [trigger];

    await waitFor(
      async () => (await queue!.getJobSchedulers()).map((s) => s.key),
      (keys) => keys.includes(schedulerIdFor(trigger.id)),
    );
  });

  it('runs a reconcile asked for during another once after it, never beside it', async () => {
    const schedules = build();
    let reading = 0;
    let most = 0;
    let reads = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    listEnabled = async () => {
      reads += 1;
      reading += 1;
      most = Math.max(most, reading);
      await gate;
      reading -= 1;
      return enabled;
    };

    const asked = [schedules.reconcile(), schedules.reconcile(), schedules.reconcile()];
    release();
    await Promise.all(asked);

    expect(reads).toBe(2);
    expect(most).toBe(1);
  });

  it('logs one line when a reconcile fails, and stays up', async () => {
    const schedules = build();
    listEnabled = async () => {
      throw new Error('Postgres is down');
    };

    await expect(schedules.reconcile()).resolves.toBeUndefined();
    expect(logged).toEqual(['schedules: reconcile failed: Postgres is down']);
  });
});

describe('Schedules — without a working Redis', () => {
  // See run-worker.test.ts: BullMQ closed between connecting and the answer to
  // its set-up question leaves a stray "Connection is closed." rejection. A
  // queue and a worker: three connections.
  it('closes cleanly before its connections are set up', async () => {
    const redis = await startRedisWithSlowSetup({ setupDelayMs: 100 });
    const stray: unknown[] = [];
    const onStray = (reason: unknown) => stray.push((reason as Error)?.message ?? reason);
    process.on('unhandledRejection', onStray);
    try {
      const schedules = new Schedules({
        redisUrl: redis.url,
        queueName: 'schedules-test',
        triggers: { listEnabled: async () => [] },
        firer: new RecordingFirer(),
        log: () => {},
      });
      await redis.setupAsked;
      await schedules.close();
      // The rejection follows the socket closing, a moment after close() returns.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(stray).toEqual([]);
    } finally {
      process.off('unhandledRejection', onStray);
      await redis.close();
    }
  });

  // main.ts awaits start(): with Redis down at boot the runner must still come
  // up. It needs no Redis, but it waits out start()'s 5-second bound and the
  // bounded closes, so it runs with the integration suites, not in every `pnpm test`.
  it.skipIf(!REDIS_URL)(
    'starts without rejecting when Redis cannot be reached',
    async () => {
      // A port nothing listens on.
      const server = createServer();
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as { port: number };
      await new Promise<void>((resolve) => server.close(() => resolve()));

      const stray: unknown[] = [];
      const onStray = (reason: unknown) => stray.push((reason as Error)?.message ?? reason);
      process.on('unhandledRejection', onStray);
      const logged: string[] = [];
      try {
        const schedules = new Schedules({
          redisUrl: `redis://127.0.0.1:${port}`,
          queueName: 'schedules-test',
          triggers: { listEnabled: async () => [] },
          firer: new RecordingFirer(),
          log: (message) => logged.push(message),
        });
        await expect(schedules.start()).resolves.toBeUndefined();
        await schedules.close();
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(stray).toEqual([]);
        // Besides the connection errors, one line says why it is not running yet.
        expect(logged.filter((line) => line.startsWith('schedules:'))).toEqual([
          'schedules: not started yet (Redis did not answer in time); reconciling every 60000 ms',
        ]);
      } finally {
        process.off('unhandledRejection', onStray);
      }
    },
    15_000,
  );
});
