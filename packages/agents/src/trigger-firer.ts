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
import type { TriggerKind } from './trigger.js';

export interface FireRequest {
  triggerId: string;
  dedupeKey: string;
  /** What the template reads: { schedule: { firedAt } }, { body, deliveryId } or { run: { id, agentId, status, output, error } }. */
  state: Record<string, unknown>;
  /** run_completed only: the run that finished. */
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
 * be queued fails that run and deletes its firing row, so its key is free too.
 */
export class TriggerFirer {
  private readonly triggers: TriggerStore;
  private readonly agents: AgentStore;
  private readonly runs: RunStore;

  constructor(private readonly opts: TriggerFirerOptions) {
    this.triggers = new TriggerStore(opts.db);
    this.agents = new AgentStore(opts.db);
    this.runs = new RunStore(opts.db);
  }

  async fire(request: FireRequest): Promise<FireResult> {
    const trigger = await this.triggers.get(request.triggerId);
    if (!trigger) return { outcome: 'not_found' };
    const prepared = await this.prepare(trigger, request.state);
    const result = await this.opts.db.tx((client) =>
      this.record(client, trigger, request, prepared),
    );
    if (result.outcome !== 'started') return result;
    try {
      await this.opts.queue.enqueue(result.runId);
    } catch {
      // A run nobody will pick up must not sit queued, and the delivery must
      // be able to try again.
      await this.runs.finish(result.runId, {
        status: 'failed',
        error: { code: 'INTERNAL', message: 'The run could not be queued.' },
      });
      await this.opts.db.query(
        'DELETE FROM trigger_firings WHERE trigger_id = $1 AND dedupe_key = $2 AND run_id = $3',
        [trigger.id, request.dedupeKey, result.runId],
      );
      return { outcome: 'queue_unavailable' };
    }
    return result;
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

    const template = trigger.inputTemplate ?? DEFAULT_TEMPLATES[trigger.kind];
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
    request: FireRequest,
    prepared: Prepared,
  ): Promise<FireResult> {
    const locked = await client.query<{ enabled: boolean }>(
      'SELECT enabled FROM triggers WHERE id = $1 FOR UPDATE',
      [trigger.id],
    );
    if (!locked.rows[0]) return { outcome: 'not_found' };
    if (!locked.rows[0].enabled) return { outcome: 'disabled' };

    const claimed = await client.query(CLAIM_KEY, [trigger.id, request.dedupeKey]);
    if (claimed.rows.length === 0) return { outcome: 'duplicate' };

    const decision = await this.decide(client, trigger, request, prepared);
    if ('outcome' in decision) {
      await client.query(
        `UPDATE trigger_firings SET outcome = $3, detail = $4
          WHERE trigger_id = $1 AND dedupe_key = $2`,
        [trigger.id, request.dedupeKey, decision.outcome, decision.detail],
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
      writePolicy: decision.writePolicy,
      input: storedInput(decision.input),
      messages: [openingMessage(decision.input, decision.asData)],
      triggerId: trigger.id,
      sourceRunId: request.sourceRunId ?? null,
    });
    await client.query(
      'UPDATE trigger_firings SET run_id = $3 WHERE trigger_id = $1 AND dedupe_key = $2',
      [trigger.id, request.dedupeKey, run.id],
    );
    return { outcome: 'started', runId: run.id };
  }

  /** The first reason to drop the firing, or what its run starts with. */
  private async decide(
    client: SqlClient,
    trigger: TriggerRecord,
    request: FireRequest,
    prepared: Prepared,
  ): Promise<Dropped | (Ready & { writePolicy: RunWritePolicy })> {
    if (!prepared.ok) return { outcome: 'skipped', detail: prepared.detail };
    let writePolicy = trigger.writePolicy;
    if (request.sourceRunId !== undefined) {
      const source = await readSource(client, request.sourceRunId, prepared.agentId);
      if (!source) return { outcome: 'skipped', detail: 'The source run no longer exists.' };
      if (source.agentInChain) {
        return { outcome: 'loop_blocked', detail: 'The agent is already in this chain.' };
      }
      if (source.chainDepth + 1 > this.opts.maxChainDepth) {
        return {
          outcome: 'loop_blocked',
          detail: `The chain reached its limit of ${this.opts.maxChainDepth} runs.`,
        };
      }
      // The stricter of the trigger's policy and the source run's (spec §Tool gateway, ceiling 2).
      if (source.writePolicy === 'always_ask') writePolicy = 'always_ask';
    }
    const { rows } = await client.query<{ started: number }>(
      `SELECT count(*)::integer AS started FROM trigger_firings
        WHERE trigger_id = $1 AND dedupe_key <> $2 AND outcome = 'started'
          AND fired_at > now() - interval '1 hour'`,
      [trigger.id, request.dedupeKey],
    );
    if (rows[0]!.started >= this.opts.maxRunsPerHour) {
      return {
        outcome: 'rate_limited',
        detail: `More than ${this.opts.maxRunsPerHour} runs in an hour.`,
      };
    }
    return { ...prepared, writePolicy };
  }
}
