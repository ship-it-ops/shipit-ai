import { describe, it, expect } from 'vitest';
import { startRedisWithSlowSetup } from '@shipit-ai/agents/testing';
import { RunWorker } from '../process/run-worker.js';

describe('RunWorker', () => {
  // BullMQ sets a connection up by asking Redis for its version. Closed after
  // connecting but before that answer, BullMQ 5.79 rejects the question with
  // nobody left to catch it: a "Connection is closed." rejection that fails a
  // test run whose tests all passed (the runner-process integration suite,
  // intermittently), and that Node reports at shutdown. A worker has two
  // connections, so two of them.
  it('leaves no stray rejection when closed while its connections are still being set up', async () => {
    const redis = await startRedisWithSlowSetup({ setupDelayMs: 100 });
    const stray: unknown[] = [];
    const onStray = (reason: unknown) => stray.push((reason as Error)?.message ?? reason);
    process.on('unhandledRejection', onStray);
    try {
      const worker = new RunWorker({
        redisUrl: redis.url,
        queueName: 'run-worker-test',
        concurrency: 1,
        runtime: { process: async () => 'finished' },
        log: () => {},
      });
      await redis.setupAsked;
      await worker.close();
      // The rejection follows the socket closing, a moment after close() returns.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(stray).toEqual([]);
    } finally {
      process.off('unhandledRejection', onStray);
      await redis.close();
    }
  });
});
