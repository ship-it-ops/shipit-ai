// Where "this trigger fired" becomes a run and a queued job, or a recorded
// reason why not. The webhook route, the schedule worker and the finished-run
// sweep all come through here, so the guards live in one place.
import { AgentStore, type AgentVersionRecord } from './agent-store.js';
import type { Db, SqlClient } from './db.js';
import {
  MAX_INPUT_JSON,
  MAX_INPUT_TEXT,
  openingMessage,
  storedInput,
  type RunInput,
} from './run-input.js';
import { RunStore, type RunWritePolicy } from './run-store.js';
import { renderTemplate } from './template.js';
import { TriggerStore, type FiringOutcome, type TriggerRecord } from './trigger-store.js';
import type { RunCompletedConfig, TriggerKind } from './trigger.js';

export interface FireRequest {
  triggerId: string;
  dedupeKey: string;
  /** What the template reads: { schedule: { firedAt } }, { body, deliveryId } or { run: { id, agentId, status, output, error } }. */
  state: Record<string, unknown>;
  /** run_completed only, and required there: the run that finished. Ignored for other kinds. */
  sourceRunId?: string;
}

export type FireResult =
  | { outcome: 'started'; runId: string }
  | { outcome: 'duplicate' | 'disabled' | 'not_found' | 'queue_unavailable' }
  | { outcome: 'rate_limited' | 'loop_blocked' | 'skipped'; detail: string };

export interface TriggerFirerOptions {
  db: Db;
  queue: { enqueue(runId: string): Promise<void> };
  /** ai.models: a firing is skipped when the agent's model is not among them. */
  models: ReadonlyArray<{ key: string }>;
  maxRunsPerHour: number;
  maxChainDepth: number;
  /** Where a run that could not be queued is reported. Defaults to console.warn. */
  log?: (message: string) => void;
}

type Dropped = { outcome: Exclude<FiringOutcome, 'started'>; detail: string };

/** What a firing would start, or why it cannot start anything. */
type Prepared =
  | { ok: true; agentId: string; version: AgentVersionRecord; input: RunInput; asData: boolean }
  | { ok: false; detail: string };
type Ready = Extract<Prepared, { ok: true }>;

interface SourceRun {
  chainDepth: number;
  writePolicy: RunWritePolicy;
  /** Whether the target agent ran anywhere in the chain that led to the source. */
  agentInChain: boolean;
}

const DEFAULT_TEMPLATES: Record<TriggerKind, string> = {
  schedule: '{{ schedule }}',
  webhook: '{{ body }}',
  run_completed: '{{ run.output }}',
};

/** The input of a trigger with no template of its own. */
function defaultTemplate(trigger: TriggerRecord): string {
  // A failed run's output is null: following failures needs the whole run
  // (id, agent, status, output, error), so the error reaches the next agent.
  if (trigger.kind === 'run_completed') {
    const { on } = trigger.config as RunCompletedConfig;
    if (on === 'failed' || on === 'any') return '{{ run }}';
  }
  return DEFAULT_TEMPLATES[trigger.kind];
}

const OVER_LIMIT = 'The input is larger than the limit.';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Only a firing that started a run holds its key: a dropped one is taken over.
const CLAIM_KEY = `INSERT INTO trigger_firings (trigger_id, dedupe_key, outcome)
VALUES ($1, $2, 'started')
ON CONFLICT (trigger_id, dedupe_key) DO UPDATE
  SET outcome = 'started', detail = '', run_id = NULL, fired_at = now()
  WHERE trigger_firings.outcome <> 'started'
RETURNING trigger_id`;

/** A string is text; a plain object is itself; anything else is wrapped as { value }. */
function toInput(value: unknown): { input: RunInput } | { detail: string } {
  if (typeof value === 'string') {
    if (value.trim() === '') return { detail: 'The input is empty.' };
    if (value.length > MAX_INPUT_TEXT) return { detail: OVER_LIMIT };
    return { input: value };
  }
  const input =
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : { value };
  if (JSON.stringify(input).length > MAX_INPUT_JSON) return { detail: OVER_LIMIT };
  return { input };
}

/** null when the source run does not exist. */
async function readSource(
  client: SqlClient,
  sourceRunId: string,
  agentId: string,
): Promise<SourceRun | null> {
  if (!UUID.test(sourceRunId)) return null;
  const { rows } = await client.query<{
    chain_depth: number;
    write_policy: RunWritePolicy;
    agent_in_chain: boolean;
  }>(
    `WITH RECURSIVE chain AS (
       SELECT id, agent_id, source_run_id FROM runs WHERE id = $1
       UNION
       SELECT r.id, r.agent_id, r.source_run_id FROM runs r JOIN chain c ON r.id = c.source_run_id
     )
     SELECT s.chain_depth, s.write_policy,
            EXISTS (SELECT 1 FROM chain WHERE agent_id = $2) AS agent_in_chain
       FROM runs s
      WHERE s.id = $1`,
    [sourceRunId, agentId],
  );
  const row = rows[0];
  return row
    ? {
        chainDepth: row.chain_depth,
        writePolicy: row.write_policy,
        agentInChain: row.agent_in_chain,
      }
    : null;
}

/**
 * Turns a firing into a run. Two firings with the same key start one run: the
 * firings of one trigger take turns on its row lock, and a key that started a
 * run stays taken. A firing that is dropped records why and leaves its key
 * free, so the same delivery can be sent again. A firing whose run could not
 * be queued leaves nothing behind: its run and firing row are deleted, so a
 * caller can try again as often as it likes. Only a run that something took in
 * the meantime is kept, and the firing then counts as started.
 *
 * fire() works on a connection of its own: it locks the trigger's row, and the
 * run it inserts references the source run's row. A caller must not call it
 * while holding a lock on either row, or the firing waits forever.
 */
export class TriggerFirer {
  private readonly triggers: TriggerStore;
  private readonly agents: AgentStore;
  private readonly runs: RunStore;
  private readonly log: (message: string) => void;

  constructor(private readonly opts: TriggerFirerOptions) {
    this.triggers = new TriggerStore(opts.db);
    this.agents = new AgentStore(opts.db);
    this.runs = new RunStore(opts.db);
    this.log = opts.log ?? console.warn;
  }

  /**
   * Starts a run for one firing, or says why not. `queue_unavailable` means the
   * run could not be queued and nothing of the firing remains; a run no longer
   * queued by then is kept and answered as `started`.
   */
  async fire(request: FireRequest): Promise<FireResult> {
    const trigger = await this.triggers.get(request.triggerId);
    if (!trigger) return { outcome: 'not_found' };
    // Without its source run a chain firing would pass every chain guard.
    let sourceRunId: string | null = null;
    if (trigger.kind === 'run_completed') {
      if (request.sourceRunId === undefined) {
        throw new Error('A run_completed trigger needs the run that finished.');
      }
      sourceRunId = request.sourceRunId;
    }
    const prepared = await this.prepare(trigger, request.state);
    const result = await this.opts.db.tx((client) =>
      this.record(client, trigger, request.dedupeKey, sourceRunId, prepared),
    );
    if (result.outcome !== 'started') return result;
    try {
      await this.opts.queue.enqueue(result.runId);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.log(`trigger ${trigger.id}: run ${result.runId} could not be queued: ${reason}`);
      // A run nobody will pick up must not sit queued, and a retried firing
      // must not add one run per attempt.
      if (await this.discard(trigger.id, request.dedupeKey, result.runId)) {
        return { outcome: 'queue_unavailable' };
      }
    }
    return result;
  }

  /**
   * Deletes a run that is still queued, with its firing row. False, with both
   * kept, when the run is no longer queued.
   */
  private async discard(triggerId: string, dedupeKey: string, runId: string): Promise<boolean> {
    const taken = new Error('The run is no longer queued.');
    try {
      await this.opts.db.tx(async (client) => {
        // The firing row first: deleting the run clears its run_id.
        await client.query(
          'DELETE FROM trigger_firings WHERE trigger_id = $1 AND dedupe_key = $2 AND run_id = $3',
          [triggerId, dedupeKey, runId],
        );
        const deleted = await client.query(
          `DELETE FROM runs WHERE id = $1 AND status = 'queued' RETURNING id`,
          [runId],
        );
        // Thrown to roll the firing row back.
        if (deleted.rows.length === 0) throw taken;
      });
    } catch (err) {
      if (err === taken) return false;
      throw err;
    }
    return true;
  }

  /** The target's published version and the rendered input, or the first reason to skip. */
  private async prepare(trigger: TriggerRecord, state: Record<string, unknown>): Promise<Prepared> {
    const agent = await this.agents.get(trigger.targetId);
    if (!agent || agent.archivedAt) return { ok: false, detail: 'The agent no longer exists.' };
    if (!agent.enabled) return { ok: false, detail: 'The agent is turned off.' };
    const version =
      agent.publishedVersion === null
        ? null
        : await this.agents.getVersion(agent.id, agent.publishedVersion);
    if (!version) return { ok: false, detail: 'The agent has no published version.' };
    if (!this.opts.models.some((m) => m.key === version.definition.model)) {
      return { ok: false, detail: "The agent's model is no longer offered." };
    }

    const template = trigger.inputTemplate ?? defaultTemplate(trigger);
    const rendered = renderTemplate(template, state, { maxLength: MAX_INPUT_JSON });
    if (rendered.overLimit) return { ok: false, detail: OVER_LIMIT };
    const converted = toInput(rendered.value);
    if ('detail' in converted) return { ok: false, detail: converted.detail };
    return {
      ok: true,
      agentId: agent.id,
      version,
      input: converted.input,
      // An administrator's own text, with nothing filled in, is instructions (D6).
      asData: trigger.inputTemplate === null || rendered.usedPlaceholder,
    };
  }

  /** Claims the key, then starts the run or records why not. Runs in the transaction. */
  private async record(
    client: SqlClient,
    trigger: TriggerRecord,
    dedupeKey: string,
    sourceRunId: string | null,
    prepared: Prepared,
  ): Promise<FireResult> {
    // The write policy is read again here: an administrator may have tightened
    // it while this firing waited for its turn.
    const locked = await client.query<{ enabled: boolean; write_policy: RunWritePolicy }>(
      'SELECT enabled, write_policy FROM triggers WHERE id = $1 FOR UPDATE',
      [trigger.id],
    );
    const row = locked.rows[0];
    if (!row) return { outcome: 'not_found' };
    if (!row.enabled) return { outcome: 'disabled' };

    const claimed = await client.query(CLAIM_KEY, [trigger.id, dedupeKey]);
    if (claimed.rows.length === 0) return { outcome: 'duplicate' };

    const decision = await this.decide(client, trigger.id, dedupeKey, sourceRunId, prepared);
    if ('outcome' in decision) {
      await client.query(
        `UPDATE trigger_firings SET outcome = $3, detail = $4
          WHERE trigger_id = $1 AND dedupe_key = $2`,
        [trigger.id, dedupeKey, decision.outcome, decision.detail],
      );
      return decision;
    }
    const run = await this.runs.createIn(client, {
      agentId: decision.agentId,
      agentVersion: decision.version.version,
      definition: decision.version.definition,
      triggerKind: trigger.kind,
      triggeredBy: `trigger:${trigger.id}`,
      mode: 'task',
      // The stricter of the trigger's policy and the source run's (spec §Tool gateway, ceiling 2).
      writePolicy: decision.sourceAsks ? 'always_ask' : row.write_policy,
      input: storedInput(decision.input),
      messages: [openingMessage(decision.input, decision.asData)],
      triggerId: trigger.id,
      sourceRunId,
    });
    await client.query(
      'UPDATE trigger_firings SET run_id = $3 WHERE trigger_id = $1 AND dedupe_key = $2',
      [trigger.id, dedupeKey, run.id],
    );
    return { outcome: 'started', runId: run.id };
  }

  /** The first reason to drop the firing, or what its run starts with. */
  private async decide(
    client: SqlClient,
    triggerId: string,
    dedupeKey: string,
    sourceRunId: string | null,
    prepared: Prepared,
  ): Promise<Dropped | (Ready & { sourceAsks: boolean })> {
    if (!prepared.ok) return { outcome: 'skipped', detail: prepared.detail };
    // The agent was read before this firing's turn. Read it again, and hold a
    // share lock until the transaction ends: an agent archived or turned off in
    // the meantime starts no run, and cannot be archived while its run is inserted.
    const agentRows = await client.query<{ enabled: boolean; archived_at: Date | null }>(
      'SELECT enabled, archived_at FROM agents WHERE id = $1 FOR SHARE',
      [prepared.agentId],
    );
    const agent = agentRows.rows[0];
    if (!agent || agent.archived_at) {
      return { outcome: 'skipped', detail: 'The agent no longer exists.' };
    }
    if (!agent.enabled) return { outcome: 'skipped', detail: 'The agent is turned off.' };
    let sourceAsks = false;
    if (sourceRunId !== null) {
      const source = await readSource(client, sourceRunId, prepared.agentId);
      if (!source) return { outcome: 'skipped', detail: 'The source run no longer exists.' };
      if (source.agentInChain) {
        return { outcome: 'loop_blocked', detail: 'The agent is already in this chain.' };
      }
      if (source.chainDepth + 1 > this.opts.maxChainDepth) {
        return {
          outcome: 'loop_blocked',
          detail: `The chain reached its limit of ${this.opts.maxChainDepth} follow-on runs.`,
        };
      }
      sourceAsks = source.writePolicy === 'always_ask';
    }
    const { rows } = await client.query<{ started: number }>(
      `SELECT count(*)::integer AS started FROM trigger_firings
        WHERE trigger_id = $1 AND dedupe_key <> $2 AND outcome = 'started'
          AND fired_at > now() - interval '1 hour'`,
      [triggerId, dedupeKey],
    );
    if (rows[0]!.started >= this.opts.maxRunsPerHour) {
      return {
        outcome: 'rate_limited',
        detail: `More than ${this.opts.maxRunsPerHour} runs in an hour.`,
      };
    }
    return { ...prepared, sourceAsks };
  }
}
