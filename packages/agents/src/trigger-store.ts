import { randomUUID } from 'node:crypto';
import type { Db } from './db.js';
import type { RunWritePolicy } from './run-store.js';
import type { TriggerConfig, TriggerDraft, TriggerKind } from './trigger.js';

export type FiringOutcome = 'started' | 'rate_limited' | 'loop_blocked' | 'skipped';

export interface TriggerRecord {
  id: string;
  targetKind: 'agent';
  targetId: string;
  kind: TriggerKind;
  config: TriggerConfig;
  inputTemplate: string | null;
  writePolicy: RunWritePolicy;
  enabled: boolean;
  /** Whether a sealed secret is stored. The secret itself is never in a record. */
  hasSecret: boolean;
  revision: number;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface TriggerFiringRecord {
  triggerId: string;
  dedupeKey: string;
  runId: string | null;
  outcome: FiringOutcome;
  detail: string;
  firedAt: string;
}

export interface TriggerWithLastFiring extends TriggerRecord {
  lastFiring: TriggerFiringRecord | null;
}

export interface UpdateTriggerPatch {
  config?: TriggerConfig;
  inputTemplate?: string | null;
  writePolicy?: RunWritePolicy;
  enabled?: boolean;
}

export class TriggerNotFoundError extends Error {
  readonly code = 'NOT_FOUND';
  constructor(id: string) {
    super(`Trigger ${id} not found`);
    this.name = 'TriggerNotFoundError';
  }
}

export class TriggerVersionConflictError extends Error {
  readonly code = 'VERSION_CONFLICT';
  constructor(
    id: string,
    readonly serverRevision: number,
  ) {
    super(`Trigger ${id} was changed by someone else (now at revision ${serverRevision})`);
    this.name = 'TriggerVersionConflictError';
  }
}

interface TriggerRow {
  id: string;
  target_kind: 'agent';
  target_id: string;
  kind: TriggerKind;
  config: TriggerConfig;
  input_template: string | null;
  write_policy: RunWritePolicy;
  enabled: boolean;
  has_secret: boolean;
  revision: number;
  created_by: string;
  updated_by: string;
  created_at: Date;
  updated_at: Date;
}

// The firing's columns are all null for a trigger that has never fired.
interface LastFiringRow extends TriggerRow {
  dedupe_key: string | null;
  run_id: string | null;
  outcome: FiringOutcome;
  detail: string;
  fired_at: Date;
}

// Named one by one so that secret_enc cannot reach a record.
const COLUMNS = `id, target_kind, target_id, kind, config, input_template, write_policy, enabled,
  secret_enc IS NOT NULL AS has_secret, revision, created_by, updated_by, created_at, updated_at`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const iso = (value: Date | string): string => new Date(value).toISOString();

function toRecord(row: TriggerRow): TriggerRecord {
  return {
    id: row.id,
    targetKind: row.target_kind,
    targetId: row.target_id,
    kind: row.kind,
    config: row.config,
    inputTemplate: row.input_template,
    writePolicy: row.write_policy,
    enabled: row.enabled,
    hasSecret: row.has_secret,
    revision: row.revision,
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function toWithLastFiring(row: LastFiringRow): TriggerWithLastFiring {
  return {
    ...toRecord(row),
    lastFiring:
      row.dedupe_key === null
        ? null
        : {
            triggerId: row.id,
            dedupeKey: row.dedupe_key,
            runId: row.run_id,
            outcome: row.outcome,
            detail: row.detail,
            firedAt: iso(row.fired_at),
          },
  };
}

/**
 * Postgres-backed store for triggers. Every mutation bumps `revision`; passing
 * `expectedRevision` makes the write conditional on it, and `undefined` forces
 * the write, as in AgentStore.
 */
export class TriggerStore {
  constructor(private readonly db: Db) {}

  async create(input: {
    targetId: string;
    trigger: TriggerDraft;
    secretEnc: Buffer | null;
    actor: string;
  }): Promise<TriggerRecord> {
    const { trigger } = input;
    const { rows } = await this.db.query<TriggerRow>(
      `INSERT INTO triggers
         (id, target_kind, target_id, kind, config, input_template, write_policy, enabled,
          secret_enc, created_by, updated_by)
       VALUES ($1, 'agent', $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $9)
       RETURNING ${COLUMNS}`,
      [
        randomUUID(),
        input.targetId,
        trigger.kind,
        JSON.stringify(trigger.config),
        trigger.inputTemplate,
        trigger.writePolicy,
        trigger.enabled,
        input.secretEnc,
        input.actor,
      ],
    );
    return toRecord(rows[0]!);
  }

  async get(id: string): Promise<TriggerRecord | null> {
    if (!UUID.test(id)) return null;
    const { rows } = await this.db.query<TriggerRow>(
      `SELECT ${COLUMNS} FROM triggers WHERE id = $1`,
      [id],
    );
    return rows[0] ? toRecord(rows[0]) : null;
  }

  /** Newest first, each with its most recent firing. */
  async listForTarget(targetId: string): Promise<TriggerWithLastFiring[]> {
    if (!UUID.test(targetId)) return [];
    const { rows } = await this.db.query<LastFiringRow>(
      `SELECT ${COLUMNS}, f.dedupe_key, f.run_id, f.outcome, f.detail, f.fired_at
         FROM triggers t
         LEFT JOIN LATERAL (
           SELECT dedupe_key, run_id, outcome, detail, fired_at
             FROM trigger_firings
            WHERE trigger_id = t.id
            ORDER BY fired_at DESC, dedupe_key
            LIMIT 1
         ) f ON true
        WHERE t.target_id = $1
        ORDER BY t.created_at DESC, t.id`,
      [targetId],
    );
    return rows.map(toWithLastFiring);
  }

  /** Oldest first. */
  async listEnabled(kind: TriggerKind): Promise<TriggerRecord[]> {
    const { rows } = await this.db.query<TriggerRow>(
      `SELECT ${COLUMNS} FROM triggers WHERE kind = $1 AND enabled ORDER BY created_at, id`,
      [kind],
    );
    return rows.map(toRecord);
  }

  async update(
    id: string,
    expectedRevision: number | undefined,
    patch: UpdateTriggerPatch,
    actor: string,
  ): Promise<TriggerRecord> {
    const changes: Array<[column: string, value: unknown]> = [];
    if (patch.config !== undefined) changes.push(['config', JSON.stringify(patch.config)]);
    if (patch.inputTemplate !== undefined) changes.push(['input_template', patch.inputTemplate]);
    if (patch.writePolicy !== undefined) changes.push(['write_policy', patch.writePolicy]);
    if (patch.enabled !== undefined) changes.push(['enabled', patch.enabled]);
    return this.write(id, expectedRevision, changes, actor);
  }

  async setSecret(
    id: string,
    expectedRevision: number | undefined,
    secretEnc: Buffer,
    actor: string,
  ): Promise<TriggerRecord> {
    return this.write(id, expectedRevision, [['secret_enc', secretEnc]], actor);
  }

  async delete(id: string, expectedRevision: number | undefined): Promise<void> {
    if (!UUID.test(id)) throw new TriggerNotFoundError(id);
    const { rows } = await this.db.query<{ id: string }>(
      `DELETE FROM triggers
        WHERE id = $1 AND ($2::integer IS NULL OR revision = $2::integer)
        RETURNING id`,
      [id, expectedRevision ?? null],
    );
    if (rows[0]) return;
    throw await this.explainMiss(id);
  }

  /** Turns off every enabled trigger of a target. Returns the kinds it turned off. */
  async disableForTarget(targetId: string, actor: string): Promise<TriggerKind[]> {
    if (!UUID.test(targetId)) return [];
    const { rows } = await this.db.query<{ kind: TriggerKind }>(
      `WITH disabled AS (
         UPDATE triggers
            SET enabled = false, revision = revision + 1, updated_by = $2, updated_at = now()
          WHERE target_id = $1 AND enabled
          RETURNING id, kind, created_at
       )
       SELECT kind FROM disabled ORDER BY created_at, id`,
      [targetId, actor],
    );
    return rows.map((row) => row.kind);
  }

  /** The sealed bytes, for the webhook route alone. null for a trigger that has none or does not exist. */
  async sealedSecret(id: string): Promise<Buffer | null> {
    if (!UUID.test(id)) return null;
    const { rows } = await this.db.query<{ secret_enc: Buffer | null }>(
      'SELECT secret_enc FROM triggers WHERE id = $1',
      [id],
    );
    return rows[0]?.secret_enc ?? null;
  }

  /** (trigger, finished run) pairs a run_completed trigger has not considered yet, oldest first. */
  async dueRunCompletions(limit: number): Promise<Array<{ triggerId: string; runId: string }>> {
    const { rows } = await this.db.query<{ trigger_id: string; run_id: string }>(
      `SELECT t.id AS trigger_id, r.id AS run_id
         FROM triggers t
         JOIN runs r ON r.agent_id = (t.config->>'sourceId')::uuid
        WHERE t.kind = 'run_completed' AND t.enabled
          AND r.mode = 'task' AND r.agent_version IS NOT NULL
          AND r.status IN ('succeeded', 'failed')
          AND (t.config->>'on' = 'any' OR t.config->>'on' = r.status)
          -- Runs that ended before the trigger last changed are not its business,
          -- and neither is anything older than a day.
          AND r.finished_at >= t.updated_at
          AND r.finished_at > now() - interval '1 day'
          AND NOT EXISTS (SELECT 1 FROM trigger_firings f
                           WHERE f.trigger_id = t.id AND f.dedupe_key = r.id::text)
        ORDER BY r.finished_at, r.id
        LIMIT $1`,
      [limit],
    );
    return rows.map((row) => ({ triggerId: row.trigger_id, runId: row.run_id }));
  }

  // Column names come from this class only, never from a caller.
  private async write(
    id: string,
    expectedRevision: number | undefined,
    changes: Array<[column: string, value: unknown]>,
    actor: string,
  ): Promise<TriggerRecord> {
    if (!UUID.test(id)) throw new TriggerNotFoundError(id);
    const all: Array<[string, unknown]> = [...changes, ['updated_by', actor]];
    const sets = all.map(([column], i) => `${column} = $${i + 3}`);
    const { rows } = await this.db.query<TriggerRow>(
      `UPDATE triggers
          SET ${sets.join(', ')}, revision = revision + 1, updated_at = now()
        WHERE id = $1 AND ($2::integer IS NULL OR revision = $2::integer)
        RETURNING ${COLUMNS}`,
      [id, expectedRevision ?? null, ...all.map(([, value]) => value)],
    );
    if (rows[0]) return toRecord(rows[0]);
    throw await this.explainMiss(id);
  }

  // A conditional write matched no row: "gone" or "someone else got there first".
  private async explainMiss(id: string): Promise<Error> {
    const { rows } = await this.db.query<{ revision: number }>(
      'SELECT revision FROM triggers WHERE id = $1',
      [id],
    );
    return rows[0]
      ? new TriggerVersionConflictError(id, rows[0].revision)
      : new TriggerNotFoundError(id);
  }
}
