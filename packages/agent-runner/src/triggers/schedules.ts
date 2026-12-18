// Schedule triggers on BullMQ: one job scheduler per enabled schedule trigger
// on the shipit-agent-schedules queue, kept in step at start, whenever the
// api-server says on the change channel that triggers changed, and on a timer
// (so a lost message only delays a change). A worker turns each job the
// schedulers make into a firing.
import { Queue, Worker, type Job } from 'bullmq';
import { Redis } from 'ioredis';
import {
  AGENT_SCHEDULES_QUEUE,
  parseRedisUrl,
  setUpBeforeClose,
  TRIGGERS_CHANGED_CHANNEL,
  type ScheduleJob,
  type TriggerFirer,
  type TriggerStore,
} from '@shipit-ai/agents';
import { ScheduleReconciler, type SchedulerPort } from './schedule-reconciler.js';

export interface SchedulesOptions {
  redisUrl: string;
  triggers: Pick<TriggerStore, 'listEnabled'>;
  firer: Pick<TriggerFirer, 'fire'>;
  queueName?: string;
  reconcileEveryMs?: number; // 60_000
  log?: (message: string) => void;
}

// Bounded like the run queue: completed jobs for a day, failed for a week.
const COMPLETED_JOB_RETENTION = { age: 24 * 3600, count: 1000 };
const FAILED_JOB_RETENTION = { age: 7 * 24 * 3600, count: 5000 };

// A firing whose run could not be queued is tried again 5 s, then 10 s later.
const FIRE_JOB_OPTIONS = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 5_000 },
  removeOnComplete: COMPLETED_JOB_RETENTION,
  removeOnFail: FAILED_JOB_RETENTION,
};

// With Redis down at boot, start() stops waiting and the timer carries on.
const START_WAIT_MS = 5_000;
const CLOSE_TIMEOUT_MS = 2_000;

/** Rejects with `message` unless `work` settles within `ms`. */
function within<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/** The port over one BullMQ queue. BullMQ reports a scheduler's id as its `key`. */
function bullmqSchedulers(queue: Queue<ScheduleJob>): SchedulerPort {
  return {
    async list() {
      const schedulers = await queue.getJobSchedulers();
      return schedulers.map((s) => ({
        id: s.key,
        cron: s.pattern ?? null,
        timezone: s.tz ?? null,
      }));
    },
    async upsert(id, cron, timezone, job) {
      await queue.upsertJobScheduler(
        id,
        { pattern: cron, tz: timezone },
        { name: 'fire', data: job, opts: FIRE_JOB_OPTIONS },
      );
    },
    async remove(id) {
      await queue.removeJobScheduler(id);
    },
  };
}

export class Schedules {
  private readonly queue: Queue<ScheduleJob>;
  private readonly worker: Worker<ScheduleJob>;
  private readonly reconciler: ScheduleReconciler;
  private readonly log: (message: string) => void;
  private subscriber: Redis | undefined;
  private timer: NodeJS.Timeout | undefined;
  private closed = false;
  /** The reconcile under way, and the one asked for while it runs. */
  private running: Promise<void> | null = null;
  private rerun: Promise<void> | null = null;

  constructor(private readonly opts: SchedulesOptions) {
    this.log = opts.log ?? console.warn;
    const queueName = opts.queueName ?? AGENT_SCHEDULES_QUEUE;
    const connection = parseRedisUrl(opts.redisUrl);
    this.queue = new Queue<ScheduleJob>(queueName, { connection });
    // Without a listener an emitted 'error' crashes the process (scar
    // redis-memory-limit-below-dataset-oomkills).
    this.queue.on('error', (err: Error) => this.log(`agent-schedules queue error: ${err.message}`));
    this.worker = new Worker<ScheduleJob>(queueName, (job) => this.fire(job), {
      connection,
      concurrency: 1,
    });
    this.worker.on('error', (err: Error) =>
      this.log(`agent-schedules worker error: ${err.message}`),
    );
    this.worker.on('failed', (job: Job<ScheduleJob> | undefined, err: Error) =>
      this.log(`schedule trigger ${job?.data.triggerId ?? '?'}: job failed: ${err.message}`),
    );
    this.reconciler = new ScheduleReconciler({
      triggers: opts.triggers,
      scheduler: bullmqSchedulers(this.queue),
      log: this.log,
    });
  }

  /**
   * Subscribes to the change channel, reconciles once, then every
   * reconcileEveryMs. Never rejects: with Redis out of reach it stops waiting
   * after a few seconds, and the subscription and the timer carry on.
   */
  async start(): Promise<void> {
    const everyMs = this.opts.reconcileEveryMs ?? 60_000;
    this.timer = setInterval(() => void this.reconcile(), everyMs);
    // A connection that subscribes can run no other command, so it is its own.
    const subscriber = new Redis(this.opts.redisUrl, { maxRetriesPerRequest: null });
    this.subscriber = subscriber;
    subscriber.on('error', (err: Error) =>
      this.log(`schedules change channel error: ${err.message}`),
    );
    subscriber.on('message', () => void this.reconcile());
    const ready = (async () => {
      await subscriber.subscribe(TRIGGERS_CHANGED_CHANNEL);
      await this.reconcile();
    })();
    await within(ready, START_WAIT_MS, 'Redis did not answer in time').catch((err: Error) => {
      if (!this.closed) {
        this.log(`schedules: not started yet (${err.message}); reconciling every ${everyMs} ms`);
      }
    });
  }

  /** Never rejects: a failure is logged. One asked for while another runs follows it. */
  reconcile(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (!this.running) {
      this.running = this.reconcileOnce().finally(() => {
        this.running = null;
      });
      return this.running;
    }
    // Everyone who asks meanwhile shares one more pass, after this one.
    this.rerun ??= this.running.then(() => {
      this.rerun = null;
      return this.reconcile();
    });
    return this.rerun;
  }

  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    const subscriber = this.subscriber;
    if (subscriber?.status === 'ready') {
      const leave = async () => {
        await subscriber.unsubscribe();
        await subscriber.quit();
      };
      await within(leave(), CLOSE_TIMEOUT_MS, 'close timed out').catch(() =>
        subscriber.disconnect(),
      );
    } else {
      // Not connected: there is nothing to leave, and Redis is not waited for.
      subscriber?.disconnect();
    }
    // A reconcile under way finishes before the queue it writes to closes.
    if (this.running) {
      await within(this.running, CLOSE_TIMEOUT_MS, 'still reconciling').catch(() => {});
    }
    await setUpBeforeClose(this.worker);
    await this.worker.close(); // waits for a firing in progress
    await setUpBeforeClose(this.queue);
    // A graceful close waits for Redis; shutdown must not.
    await within(this.queue.close(), CLOSE_TIMEOUT_MS, 'close timed out').catch(() =>
      this.queue.disconnect(),
    );
  }

  private async reconcileOnce(): Promise<void> {
    try {
      await this.reconciler.reconcile();
    } catch (err) {
      this.log(`schedules: reconcile failed: ${(err as Error).message}`);
    }
  }

  /**
   * BullMQ makes one job per scheduler and fire time, so the job's id is the
   * firing's key: a job worked twice starts one run. Throws only when the run
   * could not be queued, so that BullMQ tries the job again.
   */
  private async fire(job: Job<ScheduleJob>): Promise<void> {
    const { triggerId } = job.data;
    const result = await this.opts.firer.fire({
      triggerId,
      dedupeKey: job.id!,
      state: { schedule: { firedAt: new Date().toISOString() } },
    });
    switch (result.outcome) {
      case 'started':
      case 'duplicate':
        return;
      case 'queue_unavailable':
        throw new Error('its run could not be queued');
      case 'disabled':
      case 'not_found':
        // A stale scheduler: the next reconcile removes it.
        this.log(`schedule trigger ${triggerId}: ${result.outcome}`);
        return;
      default:
        this.log(`schedule trigger ${triggerId}: ${result.outcome} (${result.detail})`);
    }
  }
}
