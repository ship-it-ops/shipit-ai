import { describe, it, expect } from 'vitest';
import type { Redis } from 'ioredis';
import type { RunEvent, RunStore } from '@shipit-ai/agents';
import { Housekeeping } from '../process/housekeeping.js';

// The sweep's steps against stand-ins; runner-process.integration.test.ts
// covers the steps that need Postgres and Redis.
function sweeper(expired: string[]) {
  const steps: string[] = [];
  const step =
    (name: string, ids: string[] = []) =>
    async () => {
      steps.push(name);
      return ids;
    };
  const runs = {
    cancelAbandoned: step('cancelAbandoned'),
    expiredLeases: step('expiredLeases'),
    requeueStaleQueued: step('requeueStaleQueued'),
    failStalled: step('failStalled'),
    closeIdleChats: step('closeIdleChats'),
  } as unknown as RunStore;
  const enqueued: string[] = [];
  const events: RunEvent[] = [];
  const housekeeping = new Housekeeping({
    runs,
    approvals: { expireDue: step('expireDue', expired) },
    redis: {} as Redis,
    queue: {
      enqueue: async (id) => {
        enqueued.push(id);
      },
    },
    publish: (event) => events.push(event),
    chatIdleMinutes: 60,
    log: () => {},
  });
  return { housekeeping, steps, enqueued, events };
}

describe('Housekeeping sweep', () => {
  it('re-queues the runs whose approvals expired', async () => {
    const { housekeeping, steps, enqueued, events } = sweeper(['run-1', 'run-2']);
    await housekeeping.sweep();

    expect(enqueued).toEqual(['run-1', 'run-2']);
    expect(events).toEqual([
      { runId: 'run-1', status: 'queued' },
      { runId: 'run-2', status: 'queued' },
    ]);
    expect(steps.slice(-2)).toEqual(['closeIdleChats', 'expireDue']);
  });

  it('queues nothing when no approval expired', async () => {
    const { housekeeping, steps, enqueued, events } = sweeper([]);
    await housekeeping.sweep();

    expect(steps).toContain('expireDue');
    expect(enqueued).toEqual([]);
    expect(events).toEqual([]);
  });
});
