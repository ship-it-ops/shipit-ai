import { describe, it, expect, beforeEach } from 'vitest';
import { schedulerIdFor, type ScheduleJob, type TriggerRecord } from '@shipit-ai/agents';
import { ScheduleReconciler, type SchedulerPort } from '../triggers/schedule-reconciler.js';
import { scheduleTrigger } from './helpers/trigger-fixtures.js';

interface Scheduler {
  id: string;
  cron: string | null;
  timezone: string | null;
}

/** BullMQ's schedulers, in memory. `failOn` makes an upsert or remove of that id throw. */
class FakeSchedulers implements SchedulerPort {
  readonly schedulers = new Map<string, Scheduler>();
  readonly upserts: Array<[id: string, cron: string, timezone: string, job: ScheduleJob]> = [];
  readonly removals: string[] = [];
  failOn: string | null = null;

  async list(): Promise<Scheduler[]> {
    return [...this.schedulers.values()];
  }

  async upsert(id: string, cron: string, timezone: string, job: ScheduleJob): Promise<void> {
    if (id === this.failOn) throw new Error('Invalid cron pattern');
    this.upserts.push([id, cron, timezone, job]);
    this.schedulers.set(id, { id, cron, timezone });
  }

  async remove(id: string): Promise<void> {
    if (id === this.failOn) throw new Error('Redis said no');
    this.removals.push(id);
    this.schedulers.delete(id);
  }
}

describe('ScheduleReconciler', () => {
  let enabled: TriggerRecord[];
  let port: FakeSchedulers;
  let logged: string[];
  let reconciler: ScheduleReconciler;

  beforeEach(() => {
    enabled = [];
    port = new FakeSchedulers();
    logged = [];
    reconciler = new ScheduleReconciler({
      triggers: {
        listEnabled: async (kind) => {
          expect(kind).toBe('schedule');
          return enabled;
        },
      },
      scheduler: port,
      log: (message) => logged.push(message),
    });
  });

  it('creates a scheduler for an enabled schedule trigger', async () => {
    const trigger = scheduleTrigger('0 9 * * 1', 'Europe/Berlin');
    enabled = [trigger];

    expect(await reconciler.reconcile()).toEqual({ upserted: 1, removed: 0, failed: 0 });
    expect(port.upserts).toEqual([
      [`trigger~${trigger.id}`, '0 9 * * 1', 'Europe/Berlin', { triggerId: trigger.id }],
    ]);
  });

  it('leaves a scheduler alone when nothing changed', async () => {
    const trigger = scheduleTrigger('0 9 * * 1', 'Europe/Berlin');
    enabled = [trigger];
    const id = schedulerIdFor(trigger.id);
    port.schedulers.set(id, { id, cron: '0 9 * * 1', timezone: 'Europe/Berlin' });

    expect(await reconciler.reconcile()).toEqual({ upserted: 0, removed: 0, failed: 0 });
    expect(port.upserts).toEqual([]);
    expect(port.removals).toEqual([]);
  });

  it('replaces a scheduler whose cron or time zone changed', async () => {
    const newCron = scheduleTrigger('30 8 * * *', 'UTC');
    const newZone = scheduleTrigger('0 9 * * 1', 'America/New_York');
    enabled = [newCron, newZone];
    const cronId = schedulerIdFor(newCron.id);
    const zoneId = schedulerIdFor(newZone.id);
    port.schedulers.set(cronId, { id: cronId, cron: '0 8 * * *', timezone: 'UTC' });
    port.schedulers.set(zoneId, { id: zoneId, cron: '0 9 * * 1', timezone: 'Europe/Berlin' });

    expect(await reconciler.reconcile()).toEqual({ upserted: 2, removed: 0, failed: 0 });
    expect(port.upserts).toEqual([
      [cronId, '30 8 * * *', 'UTC', { triggerId: newCron.id }],
      [zoneId, '0 9 * * 1', 'America/New_York', { triggerId: newZone.id }],
    ]);
  });

  it('removes a scheduler whose trigger is gone or turned off', async () => {
    const kept = scheduleTrigger();
    enabled = [kept];
    const keptId = schedulerIdFor(kept.id);
    const goneId = schedulerIdFor('00000000-0000-4000-8000-0000000000aa');
    port.schedulers.set(keptId, { id: keptId, cron: '0 9 * * 1', timezone: 'Europe/Berlin' });
    port.schedulers.set(goneId, { id: goneId, cron: '0 9 * * 1', timezone: 'UTC' });

    expect(await reconciler.reconcile()).toEqual({ upserted: 0, removed: 1, failed: 0 });
    expect(port.removals).toEqual([goneId]);
    expect([...port.schedulers.keys()]).toEqual([keptId]);
  });

  it('leaves schedulers that are not ours', async () => {
    port.schedulers.set('knowledge-reconcile', {
      id: 'knowledge-reconcile',
      cron: '0 3 * * *',
      timezone: null,
    });

    expect(await reconciler.reconcile()).toEqual({ upserted: 0, removed: 0, failed: 0 });
    expect(port.removals).toEqual([]);
    expect([...port.schedulers.keys()]).toEqual(['knowledge-reconcile']);
  });

  it('keeps reconciling when one schedule is refused', async () => {
    const bad = scheduleTrigger('0 9 * * 1');
    const good = scheduleTrigger('0 10 * * 1');
    enabled = [bad, good];
    port.failOn = schedulerIdFor(bad.id);

    expect(await reconciler.reconcile()).toEqual({ upserted: 1, removed: 0, failed: 1 });
    expect(port.upserts.map(([id]) => id)).toEqual([schedulerIdFor(good.id)]);
    expect(logged).toEqual([
      `schedule trigger ${bad.id}: could not set its scheduler: Invalid cron pattern`,
    ]);
  });

  it('keeps reconciling when one scheduler cannot be removed', async () => {
    const stuckId = schedulerIdFor('00000000-0000-4000-8000-0000000000bb');
    const goneId = schedulerIdFor('00000000-0000-4000-8000-0000000000cc');
    port.schedulers.set(stuckId, { id: stuckId, cron: '0 9 * * 1', timezone: 'UTC' });
    port.schedulers.set(goneId, { id: goneId, cron: '0 9 * * 1', timezone: 'UTC' });
    port.failOn = stuckId;

    expect(await reconciler.reconcile()).toEqual({ upserted: 0, removed: 1, failed: 1 });
    expect(port.removals).toEqual([goneId]);
    expect(logged).toEqual([`scheduler ${stuckId}: could not remove it: Redis said no`]);
  });
});
