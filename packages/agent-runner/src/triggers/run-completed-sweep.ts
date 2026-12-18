// Chaining (run B after run A): finds the (run_completed trigger, finished
// run) pairs no firing has considered yet and fires each. The run loop asks
// for a sweep the moment it finishes a run; the timer covers a run ended by
// housekeeping or the API, or while the runner was down. Which runs count is
// decided by TriggerStore.dueRunCompletions.
import type { RunStore, TriggerFirer, TriggerStore } from '@shipit-ai/agents';

export interface RunCompletedSweepOptions {
  triggers: Pick<TriggerStore, 'dueRunCompletions'>;
  runs: Pick<RunStore, 'get'>;
  firer: Pick<TriggerFirer, 'fire'>;
  everyMs?: number; // 15_000
  log?: (message: string) => void;
}

/** The most pairs one sweep reads; the rest wait for the next one. */
const BATCH = 100;

export class RunCompletedSweep {
  private readonly log: (message: string) => void;
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;
  /** The sweep under way, and the one asked for while it runs. */
  private running: Promise<void> | null = null;
  private rerun: Promise<void> | null = null;

  constructor(private readonly opts: RunCompletedSweepOptions) {
    this.log = opts.log ?? console.warn;
  }

  /** Sweeps now, then every everyMs. */
  start(): void {
    this.timer = setInterval(() => void this.sweep(), this.opts.everyMs ?? 15_000);
    void this.sweep();
  }

  /** No sweep begins after this; one in flight finishes the pair it is firing (see settled()). */
  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
  }

  /** Resolves when the sweep in flight, if any, is done. */
  settled(): Promise<void> {
    return this.running ?? Promise.resolve();
  }

  /**
   * Fires every due pair. Asked for while running, it runs once more
   * afterwards. Never rejects: a failure is logged.
   */
  sweep(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (!this.running) {
      this.running = this.sweepOnce().finally(() => {
        this.running = null;
      });
      return this.running;
    }
    // Everyone who asks meanwhile shares one more pass, after this one.
    this.rerun ??= this.running.then(() => {
      this.rerun = null;
      return this.sweep();
    });
    return this.rerun;
  }

  private async sweepOnce(): Promise<void> {
    let due: Awaited<ReturnType<TriggerStore['dueRunCompletions']>>;
    try {
      due = await this.opts.triggers.dueRunCompletions(BATCH);
    } catch (err) {
      this.log(`run-completed sweep failed: ${(err as Error).message}`);
      return;
    }
    for (const { triggerId, runId } of due) {
      // Shutting down: the rest stay due for the next runner.
      if (this.stopped) break;
      const pair = `run-completed trigger ${triggerId}, run ${runId}`;
      try {
        await this.fire(triggerId, runId, pair);
      } catch (err) {
        this.log(`${pair}: failed: ${(err as Error).message}`);
      }
    }
  }

  /** The finished run's id is the firing's key, so a pair starts at most one run. */
  private async fire(triggerId: string, runId: string, pair: string): Promise<void> {
    const run = await this.opts.runs.get(runId);
    if (!run) {
      this.log(`${pair}: the run no longer exists`);
      return;
    }
    const { id, agentId, status, output, error } = run;
    const result = await this.opts.firer.fire({
      triggerId,
      dedupeKey: runId,
      sourceRunId: runId,
      state: { run: { id, agentId, status, output, error } },
    });
    if (result.outcome === 'started') return;
    const detail = 'detail' in result ? ` (${result.detail})` : '';
    this.log(`${pair}: ${result.outcome}${detail}`);
  }
}
