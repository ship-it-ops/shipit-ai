// Brings the job schedulers in line with the enabled schedule triggers: one
// scheduler per trigger, under the id schedulerIdFor gives it. Only those ids
// are this code's; any other scheduler on the queue is left alone.
import {
  schedulerIdFor,
  type ScheduleConfig,
  type ScheduleJob,
  type TriggerStore,
} from '@shipit-ai/agents';

/** The job schedulers of one queue. Schedules implements it over BullMQ. */
export interface SchedulerPort {
  list(): Promise<Array<{ id: string; cron: string | null; timezone: string | null }>>;
  upsert(id: string, cron: string, timezone: string, job: ScheduleJob): Promise<void>;
  remove(id: string): Promise<void>;
}

export interface ScheduleReconcilerOptions {
  triggers: Pick<TriggerStore, 'listEnabled'>;
  scheduler: SchedulerPort;
  log?: (message: string) => void;
}

// What every id schedulerIdFor makes starts with.
const OURS = schedulerIdFor('');

const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export class ScheduleReconciler {
  private readonly log: (message: string) => void;

  constructor(private readonly opts: ScheduleReconcilerOptions) {
    this.log = opts.log ?? console.warn;
  }

  /**
   * Rejects only when the triggers or the schedulers cannot be read. A
   * scheduler that cannot be set or removed is logged and counted, and the
   * others are still reconciled.
   */
  async reconcile(): Promise<{ upserted: number; removed: number; failed: number }> {
    const { scheduler } = this.opts;
    const triggers = await this.opts.triggers.listEnabled('schedule');
    const existing = new Map((await scheduler.list()).map((s) => [s.id, s]));
    const counts = { upserted: 0, removed: 0, failed: 0 };

    const wanted = new Set<string>();
    for (const trigger of triggers) {
      const id = schedulerIdFor(trigger.id);
      wanted.add(id);
      const { cron, timezone } = trigger.config as ScheduleConfig;
      const current = existing.get(id);
      // Upserting an unchanged scheduler would move its next run.
      if (current && current.cron === cron && current.timezone === timezone) continue;
      try {
        await scheduler.upsert(id, cron, timezone, { triggerId: trigger.id });
        counts.upserted += 1;
      } catch (err) {
        this.log(`schedule trigger ${trigger.id}: could not set its scheduler: ${reason(err)}`);
        counts.failed += 1;
      }
    }

    for (const id of existing.keys()) {
      if (!id.startsWith(OURS) || wanted.has(id)) continue;
      try {
        await scheduler.remove(id);
        counts.removed += 1;
      } catch (err) {
        this.log(`scheduler ${id}: could not remove it: ${reason(err)}`);
        counts.failed += 1;
      }
    }
    return counts;
  }
}
