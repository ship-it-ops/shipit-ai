import { describe, it, expect } from 'vitest';
import { RunQueue } from '../run-queue.js';
import { startRedisWithSlowSetup } from '../slow-setup-redis.js';

describe('RunQueue', () => {
  // With Redis down, BullMQ queues the command and waits for the connection:
  // the caller (an HTTP request) would wait with it. A bounded wait lets the
  // route answer 503 and fail the run instead.
  it('rejects an enqueue the queue does not take in time', async () => {
    const queue = new RunQueue({
      redisUrl: 'redis://127.0.0.1:1', // nothing listens here
      enqueueTimeoutMs: 150,
      log: () => {},
    });
    try {
      const started = Date.now();
      await expect(queue.enqueue('3f0e4c1a-0000-4000-8000-000000000000')).rejects.toThrow(
        'The run queue did not answer within 150 ms.',
      );
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      await queue.close();
    }
  });

  // BullMQ sets a connection up by asking Redis for its version. Closed after
  // connecting but before that answer, BullMQ 5.79 rejects the question with
  // nobody left to catch it: a "Connection is closed." rejection that fails a
  // test run whose tests all passed, and that Node reports at shutdown.
  it('leaves no stray rejection when closed while its connection is still being set up', async () => {
    const redis = await startRedisWithSlowSetup({ setupDelayMs: 100 });
    const stray: unknown[] = [];
    const onStray = (reason: unknown) => stray.push((reason as Error)?.message ?? reason);
    process.on('unhandledRejection', onStray);
    try {
      const queue = new RunQueue({ redisUrl: redis.url, log: () => {} });
      await redis.setupAsked;
      await queue.close();
      // The rejection follows the socket closing, a moment after close() returns.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(stray).toEqual([]);
    } finally {
      process.off('unhandledRejection', onStray);
      await redis.close();
    }
  });
});
