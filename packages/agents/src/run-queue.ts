// The shipit-agent-runs queue, for the two processes that add to it: the
// api-server (a new run, a chat message) and the runner (a run to recover).
// Jobs carry only a run id: state lives in Postgres, and the run's lease (not
// BullMQ) decides who works on it, so a duplicate job is a harmless no-op and
// `attempts` stays 1.
import { Queue, type ConnectionOptions } from 'bullmq';
import { AGENT_RUNS_QUEUE, type RunJob } from './queues.js';

// Bounded like the other queues: completed jobs for a day, failed for a week.
// The runner's schedules queue keeps its jobs the same way.
export const COMPLETED_JOB_RETENTION = { age: 24 * 3600, count: 1000 };
export const FAILED_JOB_RETENTION = { age: 7 * 24 * 3600, count: 5000 };

// With Redis down, BullMQ holds a command until the connection returns. A
// caller answering an HTTP request cannot wait that long.
const ENQUEUE_TIMEOUT_MS = 3_000;
const CLOSE_TIMEOUT_MS = 2_000;
// Set-up is a connect and two round trips. With Redis down it never finishes.
const SETUP_BEFORE_CLOSE_MS = 1_000;

export interface RunQueueOptions {
  redisUrl: string;
  queueName?: string;
  /** How long `enqueue` waits for Redis before it rejects. Defaults to 3 s. */
  enqueueTimeoutMs?: number;
  log?: (message: string) => void;
}

/** Rejects with `message` unless `work` settles within `ms`. */
export function within<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Waits, for a bounded time, until a BullMQ queue or worker has set its Redis
 * connections up. Call it before `close()`.
 *
 * BullMQ (5.79.1) sets a connection up by asking Redis for its version. Closed
 * after connecting but before that answer, it reports the failed question to
 * listeners that `close()` has just removed, which leaves an unhandled
 * "Connection is closed." rejection (investigation
 * bullmq-close-during-connection-setup-unhandled-rejection). The wait is
 * bounded because shutdown must not wait for Redis.
 */
export async function setUpBeforeClose(target: {
  waitUntilReady(): Promise<unknown>;
}): Promise<void> {
  await within(target.waitUntilReady(), SETUP_BEFORE_CLOSE_MS, 'not set up in time').catch(
    () => {},
  );
}

export class RunQueue {
  private readonly queue: Queue<RunJob>;
  private readonly enqueueTimeoutMs: number;

  constructor(opts: RunQueueOptions) {
    const log = opts.log ?? console.warn;
    this.enqueueTimeoutMs = opts.enqueueTimeoutMs ?? ENQUEUE_TIMEOUT_MS;
    this.queue = new Queue<RunJob>(opts.queueName ?? AGENT_RUNS_QUEUE, {
      connection: parseRedisUrl(opts.redisUrl),
      defaultJobOptions: {
        attempts: 1,
        removeOnComplete: COMPLETED_JOB_RETENTION,
        removeOnFail: FAILED_JOB_RETENTION,
      },
    });
    // Without a listener an emitted 'error' crashes the process (scar
    // redis-memory-limit-below-dataset-oomkills).
    this.queue.on('error', (err: Error) => log(`agent-runs queue error: ${err.message}`));
  }

  /**
   * Rejects when Redis does not take the job in time. The job may still be
   * added once Redis returns; that is harmless, because a run its caller has
   * since failed or deleted is no longer queued and no worker will claim it.
   */
  async enqueue(runId: string): Promise<void> {
    const adding = this.queue.add('run', { runId });
    adding.catch(() => {}); // settles later; the timeout below already answered
    await within(
      adding,
      this.enqueueTimeoutMs,
      `The run queue did not answer within ${this.enqueueTimeoutMs} ms.`,
    );
  }

  async close(): Promise<void> {
    await setUpBeforeClose(this.queue);
    // A graceful close waits for Redis too; shutdown must not.
    await within(this.queue.close(), CLOSE_TIMEOUT_MS, 'close timed out').catch(() =>
      this.queue.disconnect(),
    );
  }
}

// Parse a redis:// URL into the host/port/password shape BullMQ's
// ConnectionOptions expects, rather than handing BullMQ an ioredis instance
// the type checker cannot reconcile across hoisted versions. (The api-server's
// older queues keep their own copies for the same reason.)
export function parseRedisUrl(url: string): ConnectionOptions {
  const u = new URL(url);
  return {
    host: u.hostname || '127.0.0.1',
    port: u.port ? Number(u.port) : 6379,
    password: u.password || undefined,
    username: u.username || undefined,
    db: u.pathname && u.pathname.length > 1 ? Number(u.pathname.slice(1)) : undefined,
    maxRetriesPerRequest: null,
  };
}
