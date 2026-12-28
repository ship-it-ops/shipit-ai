// The run loop: the one AgentRuntime implementation (design §Run lifecycle).
//
// It works as a state machine over the stored transcript. Each pass reads the
// last message and does the one thing that state needs:
//   - a user or tool message: call the model for the next step;
//   - an assistant message with tool calls: settle those calls (decide, run,
//     record) and append their results as one tool message, or, while a call
//     waits for a person's approval, park the run;
//   - an assistant message without tool calls: end the run, or the chat turn.
// Because the decision is made from Postgres every time, resuming after a
// crash is the same code path as running normally.
import { randomUUID } from 'node:crypto';
import {
  RunLeaseLostError,
  hashToolInput,
  resolveTools,
  type AgentLimits,
  type ApprovalStore,
  type ResolvedTool,
  type RunErrorCode,
  type RunEvent,
  type RunRecord,
  type RunStore,
  type StartToolCallInput,
  type StoredMessage,
  type ToolCallRecord,
} from '@shipit-ai/agents';
import type { AiModelConfig } from '@shipit-ai/shared';
import { ModelCallError, type ModelClient, type ModelStepResult } from '../model/model-client.js';
import {
  STEP_LIMIT_NOTE,
  isStepLimitNote,
  stepLimitNote,
  toolResultMessage,
} from '../model/messages.js';
import type { RunnerTool, ToolContext } from '../tools/runner-tool.js';

export type ProcessOutcome = 'finished' | 'waiting' | 'not_claimed' | 'lease_lost';

/** The seam the worker depends on; a hosted runtime could implement it later. */
export interface AgentRuntime {
  /** Claims the run and works on it until it ends, parks, or another worker takes it. */
  process(runId: string): Promise<ProcessOutcome>;
}

export interface AgentLoopOptions {
  runs: RunStore;
  model: ModelClient;
  /** Every tool the runner can offer; each run sees the ones its grants allow. */
  tools: RunnerTool[];
  /** The instance's model catalog (ai.models). */
  models: AiModelConfig[];
  /** Instance ceilings (ai.limits). The lower of these and the agent's own apply. */
  ceilings: AgentLimits;
  /** A tool result longer than this, as JSON, is truncated in the model's context. */
  toolResultChars: number;
  /** Where a call that must ask gets its approval, and where the loop reads the decisions. */
  approvals: Pick<ApprovalStore, 'open' | 'forRun'>;
  /** An approval nobody decides in this many hours expires (ai.approvals.ttlHours). */
  approvalTtlHours: number;
  /** Identifies this worker in run leases. */
  owner: string;
  leaseSeconds?: number;
  renewEveryMs?: number;
  now?: () => Date;
  publish?: (event: RunEvent) => void;
  /** Called once a run has ended (succeeded, failed or cancelled), after the status was published. */
  onRunFinished?: (run: RunRecord) => void;
  log?: (message: string) => void;
}

interface ToolCallRequest {
  callId: string;
  name: string;
  input: unknown;
}

interface Offered {
  resolved: ResolvedTool;
  tool: RunnerTool;
}

interface ToolResult {
  callId: string;
  name: string;
  output: unknown;
}

interface ToolError {
  code: string;
  message: string;
}

type AbortReason = 'cancelled' | 'lease_lost';

/** Steps and tokens counted against the limits: the run's, or a chat turn's. */
interface Usage {
  steps: number;
  tokens: number;
}

// A finished run's outcome, or a reason to stop without touching the run.
type Stop = { kind: 'end'; outcome: ProcessOutcome };

const LIVE_CALL: ReadonlySet<ToolCallRecord['status']> = new Set(['pending', 'executing']);

// The longest summary a person is shown for an approval.
const SUMMARY_CHARS = 300;

const OUTCOME_UNKNOWN: ToolError = {
  code: 'OUTCOME_UNKNOWN',
  message:
    'The runner stopped while this call was running, so it may or may not have taken effect. Check its result before trying again.',
};

const APPROVAL_MISMATCH: ToolError = {
  code: 'APPROVAL_MISMATCH',
  message: 'The input differs from the one a person approved.',
};

const unknownTool = (name: string): ToolError => ({
  code: 'UNKNOWN_TOOL',
  message: `There is no tool named ${name}. Use only the tools you were given.`,
});

export class AgentLoop implements AgentRuntime {
  private readonly leaseSeconds: number;
  private readonly renewEveryMs: number;
  private readonly now: () => Date;

  constructor(private readonly opts: AgentLoopOptions) {
    this.leaseSeconds = opts.leaseSeconds ?? 60;
    this.renewEveryMs = opts.renewEveryMs ?? 5_000;
    this.now = opts.now ?? (() => new Date());
  }

  async process(runId: string): Promise<ProcessOutcome> {
    // A fresh name per claim, not per process: the runner works several runs
    // at once, and a slot that lost a run must not pass for the slot that
    // took it over.
    const holder = `${this.opts.owner}:${randomUUID().slice(0, 8)}`;
    const run = await this.opts.runs.claim(runId, holder, this.leaseSeconds);
    if (!run) return 'not_claimed';
    this.publish({ runId, status: 'running' });

    // The lease heartbeat doubles as the cancel check: a cancel request or a
    // takeover aborts whatever the run is waiting on.
    const control = new AbortController();
    // A monotonic clock: a wall-clock jump must neither give a healthy run up
    // nor keep a lost one.
    let renewedAt = performance.now();
    const heartbeat = setInterval(() => {
      this.opts.runs.renewLease(runId, holder, this.leaseSeconds).then(
        (lease) => {
          renewedAt = performance.now();
          if (!lease.held) control.abort('lease_lost' satisfies AbortReason);
          else if (lease.cancelRequested) control.abort('cancelled' satisfies AbortReason);
        },
        (err: Error) => {
          this.log(`run ${runId}: lease renewal failed: ${err.message}`);
          // A lease nobody could renew for its whole length has run out: the
          // run may be another worker's by now, so stop as if it were.
          if (performance.now() - renewedAt >= this.leaseSeconds * 1000) {
            control.abort('lease_lost' satisfies AbortReason);
          }
        },
      );
    }, this.renewEveryMs);

    try {
      return await this.drive(holder, run, control.signal);
    } catch (err) {
      if (err instanceof RunLeaseLostError) return 'lease_lost';
      throw err;
    } finally {
      clearInterval(heartbeat);
    }
  }

  private async drive(
    holder: string,
    claimed: RunRecord,
    signal: AbortSignal,
  ): Promise<ProcessOutcome> {
    const { runs } = this.opts;
    let run = claimed;
    const definition = run.definition;
    const model = this.opts.models.find((m) => m.key === definition.model);
    if (!model) {
      return this.fail(
        holder,
        run,
        'MODEL_ERROR',
        `Model ${definition.model} is not offered on this instance.`,
      );
    }
    const limits = lowest(definition.limits, this.opts.ceilings);
    const offered = await this.offerTools(run, model);
    // A task run's limits cover the whole run. A chat run's step, token and
    // time limits cover one turn (from a user message to the answer): counted
    // over the whole conversation they would end every chat after a few
    // questions, since each step resends the transcript. The daily cap still
    // bounds what a conversation spends.
    const chat = run.mode === 'chat';
    const clockStart = chat ? this.now() : await this.taskClockStart(run);
    const base = chat ? { steps: run.steps, tokens: run.inputTokens + run.outputTokens } : null;
    const used = (r: RunRecord): Usage => ({
      steps: r.steps - (base?.steps ?? 0),
      tokens: r.inputTokens + r.outputTokens - (base?.tokens ?? 0),
    });

    for (;;) {
      const messages = await runs.listMessages(run.id);
      const last = messages.at(-1);
      if (last?.role === 'assistant') {
        const calls = toolCallsOf(last.content);
        if (calls.length > 0) {
          const { results, waiting } = await this.settleCalls(
            holder,
            run,
            last.seq,
            calls,
            offered,
            signal,
          );
          const stopped = this.stopFor(signal);
          if (stopped === 'lease_lost') return 'lease_lost';
          if (waiting) {
            // Parking settles a cancel that arrived meanwhile, as for a chat.
            const parked = await runs.waitForApproval(run.id, holder);
            // The run ended meanwhile, and no other worker holds it.
            if (!parked) return 'finished';
            // Every approval was decided before the run could park, and a
            // decision does not resume a run that is still running: settle
            // the step again now.
            if (parked.status === 'running') continue;
            if (parked.status === 'cancelled') {
              this.announceEnd(parked);
              return 'finished';
            }
            this.publish({ runId: run.id, status: 'waiting_approval' });
            return 'waiting';
          }
          // On resume the transcript still ends with the model's calls, so
          // every result of the step is appended here, together, in call order.
          await this.append(holder, run, [toolResultMessage(results)]);
          continue;
        }
        if (run.mode === 'chat') {
          // Parking settles a cancel that arrived while the turn's last step
          // was returning, which neither the heartbeat nor checkBeforeStep saw.
          const parked = await runs.waitForInput(run.id, holder);
          const cancelled = parked?.status === 'cancelled';
          this.publish({ runId: run.id, status: cancelled ? 'cancelled' : 'waiting_input' });
          return cancelled ? 'finished' : 'waiting';
        }
        return this.end(holder, run, {
          status: 'succeeded',
          output: { text: textOf(last.content) },
        });
      }

      const blocked = await this.checkBeforeStep(holder, run, used, limits, clockStart, signal);
      if (blocked) return blocked.outcome;
      if (isLastStep(used(run), limits) && !isStepLimitNote(last?.content)) {
        await this.append(holder, run, [stepLimitNote()]);
        continue;
      }

      const step = await this.callModel(
        holder,
        run,
        used(run),
        model,
        definition,
        messages,
        offered,
        limits,
        clockStart,
        signal,
      );
      if ('kind' in step) return step.outcome;
      if (step.finish === 'refusal') {
        await runs.recordStep(run.id, step.usage);
        return this.fail(
          holder,
          run,
          'MODEL_REFUSED',
          step.text || 'The model declined to answer.',
        );
      }
      if (step.messages.length === 0 || (step.finish === 'error' && step.toolCalls.length === 0)) {
        await runs.recordStep(run.id, step.usage);
        return this.fail(holder, run, 'MODEL_ERROR', 'The model stopped without an answer.');
      }
      const lastStep = isLastStep(used(run), limits);
      await this.append(holder, run, step.messages);
      run = await runs.recordStep(run.id, step.usage);
      if (lastStep && step.toolCalls.length > 0) {
        // Asked to answer, the model called a tool anyway. Nothing runs past
        // the limit: the call stays in the transcript, unrun.
        return this.fail(
          holder,
          run,
          'STEP_LIMIT',
          `The run reached its limit of ${limits.maxSteps} model steps.`,
        );
      }
      if (step.finish === 'length' && step.toolCalls.length === 0) {
        await runs.addWarning(run.id, "The answer was cut off at the model's output limit.");
      }
    }
  }

  /**
   * When a task run's time limit counts from: its start, or the last time one
   * of its approvals was decided or expired, whichever is later. Time spent
   * waiting for a person does not count, and a crash or a second delivery of
   * the run does not restart the clock.
   */
  private async taskClockStart(run: RunRecord): Promise<Date> {
    let start = new Date(run.startedAt ?? Date.now()).getTime();
    for (const approval of await this.opts.approvals.forRun(run.id)) {
      if (approval.decidedAt) start = Math.max(start, Date.parse(approval.decidedAt));
    }
    return new Date(start);
  }

  /** The tools this run may offer, with a warning for each grant it cannot honour. */
  private async offerTools(run: RunRecord, model: AiModelConfig): Promise<Map<string, Offered>> {
    const byId = new Map(this.opts.tools.map((t) => [t.descriptor.id, t]));
    const { tools, warnings } = resolveTools(
      run.definition,
      this.opts.tools.map((t) => t.descriptor),
      run.writePolicy,
    );
    const notes = [...warnings];
    // Tools granted `allow` and `ask` alike: a call to one that must ask
    // waits for a person before it runs (settleCalls).
    let usable = tools;
    if (!model.tools && usable.length > 0) {
      notes.push(`Model ${model.key} cannot call tools, so none were offered.`);
      usable = [];
    }
    if (run.definition.output.schema) {
      notes.push('Structured output is not available yet; the run returns text.');
    }
    for (const note of notes) await this.opts.runs.addWarning(run.id, note);
    return new Map(usable.map((t) => [t.modelName, { resolved: t, tool: byId.get(t.id)! }]));
  }

  /** Cancel, limits and the daily cap, checked before every model step. */
  private async checkBeforeStep(
    holder: string,
    run: RunRecord,
    used: (run: RunRecord) => Usage,
    limits: AgentLimits,
    clockStart: Date,
    signal: AbortSignal,
  ): Promise<Stop | null> {
    const stopped = this.stopFor(signal);
    if (stopped === 'lease_lost') return { kind: 'end', outcome: 'lease_lost' };
    const current = (await this.opts.runs.get(run.id)) ?? run;
    if (stopped === 'cancelled' || current.cancelRequested) {
      return { kind: 'end', outcome: await this.end(holder, run, { status: 'cancelled' }) };
    }
    const failWith = async (code: RunErrorCode, message: string): Promise<Stop> => ({
      kind: 'end',
      outcome: await this.fail(holder, run, code, message),
    });
    const spent = used(current);
    if (spent.steps >= limits.maxSteps) {
      return failWith('STEP_LIMIT', `The run reached its limit of ${limits.maxSteps} model steps.`);
    }
    if (spent.tokens >= limits.maxTokens) {
      return failWith(
        'BUDGET_EXCEEDED',
        `The run used ${spent.tokens} tokens, over its limit of ${limits.maxTokens}.`,
      );
    }
    if (this.now().getTime() - clockStart.getTime() >= limits.timeoutSeconds * 1000) {
      return failWith('TIMEOUT', `The run passed its timeout of ${limits.timeoutSeconds} seconds.`);
    }
    const today = await this.opts.runs.tokensOnDay(run.agentId, this.now());
    if (today >= limits.dailyTokens) {
      return failWith(
        'DAILY_LIMIT',
        `The agent used ${today} tokens today, over its daily limit of ${limits.dailyTokens}.`,
      );
    }
    return null;
  }

  private async callModel(
    holder: string,
    run: RunRecord,
    spent: Usage,
    model: AiModelConfig,
    definition: RunRecord['definition'],
    messages: Array<{ content: StoredMessage }>,
    offered: Map<string, Offered>,
    limits: AgentLimits,
    clockStart: Date,
    signal: AbortSignal,
  ): Promise<ModelStepResult | Stop> {
    // The step may run until the run's timeout, and no longer.
    const remainingMs = clockStart.getTime() + limits.timeoutSeconds * 1000 - this.now().getTime();
    // On the last step the run may take, ask for an answer: a model still
    // exploring would otherwise spend the whole budget and end with nothing.
    // The note is in the instructions and (stepLimitNote) at the end of the
    // transcript. The tools stay declared: with them gone from a transcript
    // that used them, Gemini invents tool names instead of answering (seen live).
    const instructions = isLastStep(spent, limits)
      ? `${definition.instructions}\n\n${STEP_LIMIT_NOTE}`
      : definition.instructions;
    const stepSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.max(remainingMs, 1))]);
    try {
      return await this.opts.model.step({
        model,
        instructions,
        messages: forModel(messages.map((m) => m.content)),
        tools: [...offered.values()].map(({ resolved }) => ({
          name: resolved.modelName,
          description: resolved.description,
          inputSchema: resolved.inputSchema,
        })),
        ...(definition.effort ? { effort: definition.effort } : {}),
        signal: stepSignal,
      });
    } catch (err) {
      if (!(err instanceof ModelCallError)) throw err;
      if (err.code !== 'ABORTED') {
        return { kind: 'end', outcome: await this.fail(holder, run, err.code, err.message) };
      }
      const stopped = this.stopFor(signal);
      if (stopped === 'lease_lost') return { kind: 'end', outcome: 'lease_lost' };
      if (stopped === 'cancelled') {
        return { kind: 'end', outcome: await this.end(holder, run, { status: 'cancelled' }) };
      }
      return {
        kind: 'end',
        outcome: await this.fail(
          holder,
          run,
          'TIMEOUT',
          `The run passed its timeout of ${limits.timeoutSeconds} seconds.`,
        ),
      };
    }
  }

  /**
   * Resolves every call of one model step and returns their results in call
   * order. A call with a finished audit row reuses that row's result (the
   * runner stopped after recording it, a person denied it, or its approval
   * expired). Reads run in parallel; writes and deletes run one at a time,
   * after the reads.
   *
   * A call to a tool that must ask is recorded `pending` with an approval,
   * and runs once a person approves it, only with the input they approved.
   * While any call of the step waits for a decision, `waiting` is true and no
   * call of the step runs: the run parks, and the step is settled again when
   * it resumes. Running the others first would run writes out of call order.
   */
  private async settleCalls(
    holder: string,
    run: RunRecord,
    messageSeq: number,
    calls: ToolCallRequest[],
    offered: Map<string, Offered>,
    signal: AbortSignal,
  ): Promise<{ results: ToolResult[]; waiting: boolean }> {
    const { runs, approvals } = this.opts;
    // The approvals before the calls: a decision that finishes a call (denied,
    // expired) does it in the same transaction, so a call read afterwards is
    // never behind its approval.
    const decisions = new Map((await approvals.forRun(run.id)).map((a) => [a.id, a]));
    const recorded = new Map((await runs.listToolCalls(run.id)).map((c) => [c.callId, c]));
    const outputs: unknown[] = new Array(calls.length);
    const asks: Array<() => Promise<void>> = [];
    const reads: Array<() => Promise<void>> = [];
    const writes: Array<() => Promise<void>> = [];
    let waiting = false;

    calls.forEach((call, i) => {
      const prior = recorded.get(call.callId);
      if (prior && !LIVE_CALL.has(prior.status)) {
        outputs[i] = this.resultOf(prior);
        return;
      }
      const entry = offered.get(call.name);
      const baseOf = (resolved: ResolvedTool) => ({
        runId: run.id,
        callId: call.callId,
        messageSeq,
        toolId: resolved.id,
        service: resolved.service,
        effect: resolved.effect,
        policy: resolved.policy,
        decision: resolved.policy === 'ask' ? ('ask' as const) : ('allow' as const),
        input: call.input ?? null,
      });
      // Ends the call's own row `failed`, without running it.
      const fail = (row: ToolCallRecord, error: ToolError) => {
        reads.push(async () => {
          await runs.finishToolCall(row.id, { status: 'failed', error });
          outputs[i] = { error };
        });
      };
      const runIt = ({ resolved, tool }: Offered, input: Record<string, unknown>) => {
        (resolved.effect === 'read' ? reads : writes).push(async () => {
          outputs[i] = await this.execute(holder, baseOf(resolved), tool, input, {
            runId: run.id,
            agentId: run.agentId,
            signal,
          });
        });
      };

      // A write or delete that was running when the runner stopped is never
      // repeated (design decision 13): the model is told to check first. The
      // effect is the stored one, so this holds whatever the runner offers
      // now, approved or not. The same holds against a worker that is alive
      // but lost the run: the store starts a call only for the lease holder,
      // and never starts a write already in flight.
      if (
        prior?.status === 'executing' &&
        (prior.effect === 'write' || prior.effect === 'delete')
      ) {
        writes.push(async () => {
          await runs.finishToolCall(prior.id, {
            status: 'outcome_unknown',
            error: OUTCOME_UNKNOWN,
          });
          outputs[i] = { error: OUTCOME_UNKNOWN };
        });
        return;
      }

      // A call that has an approval follows it first, whatever the runner
      // offers now: while the approval is pending the step waits (a pending
      // approval would otherwise outlive its call and hold the run's next
      // park), and only an approved call goes on to be checked and run.
      if (prior?.approvalId) {
        const approval = decisions.get(prior.approvalId);
        if (approval?.status === 'pending') {
          waiting = true;
          return;
        }
        // A denied or expired approval finished its call, which was reused above.
        if (approval?.status !== 'approved') {
          throw new Error(
            `Tool call ${prior.id} is ${prior.status} but its approval is ${approval?.status ?? 'missing'}.`,
          );
        }
        if (!entry) {
          fail(prior, unknownTool(call.name));
          return;
        }
        const parsed = entry.tool.parse(call.input);
        if (!parsed.ok) {
          fail(prior, { code: 'INVALID_INPUT', message: parsed.message });
          return;
        }
        if (hashToolInput(parsed.value) !== approval.inputHash) {
          fail(prior, APPROVAL_MISMATCH);
          return;
        }
        runIt(entry, parsed.value);
        return;
      }

      if (!entry) {
        reads.push(async () => {
          const error = unknownTool(call.name);
          await runs.startToolCall(
            {
              runId: run.id,
              callId: call.callId,
              messageSeq,
              toolId: call.name,
              service: null,
              effect: null,
              policy: 'off',
              decision: 'deny',
              status: 'denied',
              input: call.input ?? null,
              error,
            },
            holder,
          );
          outputs[i] = { error };
        });
        return;
      }
      const { resolved, tool } = entry;
      const parsed = tool.parse(call.input);
      if (!parsed.ok) {
        reads.push(async () => {
          const error = { code: 'INVALID_INPUT', message: parsed.message };
          await runs.startToolCall({ ...baseOf(resolved), status: 'failed', error }, holder);
          outputs[i] = { error };
        });
        return;
      }
      // No approval yet: ask, once, and wait for the decision.
      if (resolved.policy === 'ask') {
        asks.push(async () => {
          await approvals.open(
            { ...baseOf(resolved), status: 'pending', inputHash: hashToolInput(parsed.value) },
            {
              summary: approvalSummary(resolved.id, parsed.value),
              ttlHours: this.opts.approvalTtlHours,
            },
            holder,
          );
        });
        waiting = true;
        return;
      }
      runIt(entry, parsed.value);
    });

    // One at a time, in call order: each takes the run's row lock.
    for (const task of asks) await task();
    if (waiting) return { results: [], waiting };
    await Promise.all(reads.map((task) => task()));
    for (const task of writes) {
      // The heartbeat saw the run go to another worker: the rest is theirs.
      if (this.stopFor(signal) === 'lease_lost') break;
      await task();
    }
    return {
      results: calls.map((call, i) => ({
        callId: call.callId,
        name: call.name,
        output: outputs[i],
      })),
      waiting,
    };
  }

  /** Runs one call with its audit row written before and after. */
  private async execute(
    holder: string,
    base: Omit<StartToolCallInput, 'status'>,
    tool: RunnerTool,
    input: Record<string, unknown>,
    context: ToolContext,
  ): Promise<unknown> {
    const { runs } = this.opts;
    const row = await runs.startToolCall({ ...base, status: 'executing' }, holder);
    try {
      const output = await tool.execute(input, context);
      const fitted = this.fit(output);
      await runs.finishToolCall(row.id, {
        status: 'succeeded',
        output: output ?? null,
        outputTruncated: fitted.truncated,
      });
      return fitted.value;
    } catch (err) {
      const error = { code: 'TOOL_ERROR', message: (err as Error).message };
      await runs.finishToolCall(row.id, { status: 'failed', error });
      return { error };
    }
  }

  /** The result a recorded call gives the model. */
  private resultOf(call: ToolCallRecord): unknown {
    if (call.status === 'succeeded') return this.fit(call.output).value;
    return { error: call.error };
  }

  /** A result too long for context is cut, with a note; the audit row keeps it whole. */
  private fit(output: unknown): { value: unknown; truncated: boolean } {
    const text = JSON.stringify(output ?? null);
    const limit = this.opts.toolResultChars;
    if (text.length <= limit) return { value: output ?? null, truncated: false };
    // A recorded result is cut the same way on every retry of the run.
    const content = cutBetweenCharacters(text, limit);
    return {
      value: {
        truncated: true,
        note: `Result truncated to ${content.length} of ${text.length} characters.`,
        content,
      },
      truncated: true,
    };
  }

  private async append(holder: string, run: RunRecord, messages: StoredMessage[]): Promise<void> {
    const appended = await this.opts.runs.appendMessages(run.id, messages, holder);
    const last = appended.at(-1);
    if (last) this.publish({ runId: run.id, seq: last.seq });
  }

  private async end(
    holder: string,
    run: RunRecord,
    outcome: { status: 'succeeded'; output: unknown } | { status: 'cancelled' },
  ): Promise<ProcessOutcome> {
    const done = await this.opts.runs.finish(run.id, outcome, holder);
    if (done) this.announceEnd(done);
    return 'finished';
  }

  private async fail(
    holder: string,
    run: RunRecord,
    code: RunErrorCode,
    message: string,
  ): Promise<ProcessOutcome> {
    const done = await this.opts.runs.finish(
      run.id,
      { status: 'failed', error: { code, message } },
      holder,
    );
    if (done) this.announceEnd(done);
    return 'finished';
  }

  /** The run is over: its status goes out, then whoever waits for finished runs hears. */
  private announceEnd(run: RunRecord): void {
    this.publish({ runId: run.id, status: run.status });
    try {
      this.opts.onRunFinished?.(run);
    } catch (err) {
      this.log(`run ${run.id}: onRunFinished failed: ${(err as Error).message}`);
    }
  }

  private stopFor(signal: AbortSignal): AbortReason | null {
    return signal.aborted ? (signal.reason as AbortReason) : null;
  }

  private publish(event: RunEvent): void {
    try {
      this.opts.publish?.(event);
    } catch (err) {
      this.log(`run ${event.runId}: publish failed: ${(err as Error).message}`);
    }
  }

  private log(message: string): void {
    (this.opts.log ?? console.warn)(message);
  }
}

/** What a person is asked to approve, in a line: the tool and its input, cut to fit. */
function approvalSummary(toolId: string, input: unknown): string {
  const text = `${toolId} ${JSON.stringify(input)}`;
  if (text.length <= SUMMARY_CHARS) return text;
  return `${cutBetweenCharacters(text, SUMMARY_CHARS - 1)}…`;
}

/**
 * The first `limit` UTF-16 units of `text`, one fewer when the cut would split
 * a surrogate pair: half of one is not valid jsonb.
 */
function cutBetweenCharacters(text: string, limit: number): string {
  const cut = text.slice(0, limit);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

function isLastStep(spent: Usage, limits: AgentLimits): boolean {
  return spent.steps + 1 >= limits.maxSteps;
}

function lowest(own: AgentLimits, ceilings: AgentLimits): AgentLimits {
  return {
    maxSteps: Math.min(own.maxSteps, ceilings.maxSteps),
    maxTokens: Math.min(own.maxTokens, ceilings.maxTokens),
    timeoutSeconds: Math.min(own.timeoutSeconds, ceilings.timeoutSeconds),
    dailyTokens: Math.min(own.dailyTokens, ceilings.dailyTokens),
  };
}

/**
 * The transcript as the model is shown it. Stored messages are passed as they
 * are, with one omission: a last-step note belongs to the question that ran
 * out of steps. Replayed on a later question, "you cannot call tools any
 * more" would talk the model out of its tools for the rest of a chat.
 */
function forModel(messages: StoredMessage[]): StoredMessage[] {
  let lastQuestion = -1;
  messages.forEach((m, i) => {
    if (m.role === 'user' && !isStepLimitNote(m)) lastQuestion = i;
  });
  return messages.filter((m, i) => !(isStepLimitNote(m) && i < lastQuestion));
}

/** The tool calls in a stored assistant message, in order. */
function toolCallsOf(message: StoredMessage): ToolCallRequest[] {
  const content = message.content;
  if (!Array.isArray(content)) return [];
  return content
    .filter(
      (part): part is { type: 'tool-call'; toolCallId: string; toolName: string; input: unknown } =>
        (part as { type?: string })?.type === 'tool-call',
    )
    .map((part) => ({ callId: part.toolCallId, name: part.toolName, input: part.input }));
}

/** The text of a stored assistant message. */
function textOf(message: StoredMessage): string {
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(
      (part): part is { type: 'text'; text: string } =>
        (part as { type?: string })?.type === 'text',
    )
    .map((part) => part.text)
    .join('');
}
