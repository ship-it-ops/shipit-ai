import { randomUUID } from 'node:crypto';
import type { Db, SqlClient } from './db.js';
import type { ToolEffect } from './definition.js';
import {
  TERMINAL_RUN_STATUSES,
  expirePendingApprovals,
  insertToolCall,
  type RunStatus,
  type StartToolCallInput,
  type ToolCallRecord,
} from './run-store.js';

export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired';

export interface ApprovalRecord {
  id: string;
  runId: string;
  toolCallId: string;
  summary: string;
  inputHash: string;
  status: ApprovalStatus;
  requestedAt: string;
  expiresAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  reason: string | null;
}

/** An approval with what a person needs to decide it. */
export interface ApprovalView extends ApprovalRecord {
  agentId: string;
  agentName: string;
  agentCreatedBy: string;
  toolId: string;
  service: string | null;
  effect: ToolEffect | null;
  input: unknown;
}

export class ApprovalNotFoundError extends Error {
  readonly code = 'NOT_FOUND';
  constructor(id: string) {
    super(`Approval ${id} not found`);
    this.name = 'ApprovalNotFoundError';
  }
}

export class ApprovalNotPendingError extends Error {
  readonly code = 'APPROVAL_NOT_PENDING';
  constructor(
    id: string,
    readonly status: ApprovalStatus,
  ) {
    super(`Approval ${id} is ${status}, not pending`);
    this.name = 'ApprovalNotPendingError';
  }
}

interface ApprovalRow {
  id: string;
  run_id: string;
  tool_call_id: string;
  summary: string;
  input_hash: string;
  status: ApprovalStatus;
  requested_at: Date;
  expires_at: Date;
  decided_by: string | null;
  decided_at: Date | null;
  reason: string | null;
}

interface ApprovalViewRow extends ApprovalRow {
  agent_id: string;
  agent_name: string;
  agent_created_by: string;
  tool_id: string;
  service: string | null;
  effect: ToolEffect | null;
  input: unknown;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PAGE = 200;

const VIEW = `
  SELECT a.*, r.agent_id, ag.name AS agent_name, ag.created_by AS agent_created_by,
         c.tool_id, c.service, c.effect, c.input
    FROM approvals a
    JOIN runs r ON r.id = a.run_id
    JOIN agents ag ON ag.id = r.agent_id
    JOIN tool_calls c ON c.id = a.tool_call_id`;

const iso = (value: Date | string): string => new Date(value).toISOString();

function toApproval(row: ApprovalRow): ApprovalRecord {
  return {
    id: row.id,
    runId: row.run_id,
    toolCallId: row.tool_call_id,
    summary: row.summary,
    inputHash: row.input_hash,
    status: row.status,
    requestedAt: iso(row.requested_at),
    expiresAt: iso(row.expires_at),
    decidedBy: row.decided_by,
    decidedAt: row.decided_at ? iso(row.decided_at) : null,
    reason: row.reason,
  };
}

function toView(row: ApprovalViewRow): ApprovalView {
  return {
    ...toApproval(row),
    agentId: row.agent_id,
    agentName: row.agent_name,
    agentCreatedBy: row.agent_created_by,
    toolId: row.tool_id,
    service: row.service,
    effect: row.effect,
    input: row.input,
  };
}

async function viewIn(client: SqlClient, id: string): Promise<ApprovalView | null> {
  const { rows } = await client.query<ApprovalViewRow>(`${VIEW} WHERE a.id = $1`, [id]);
  return rows[0] ? toView(rows[0]) : null;
}

/**
 * Postgres-backed store for approvals: a person's decision on a tool call an
 * agent may not make alone. The run loop opens one and parks the run; a
 * person approves or denies it; a run whose approvals are all settled goes
 * back to `queued` for a worker to pick up.
 *
 * Every write takes the run's row lock first and its approvals' second, the
 * order RunStore's cancel and park take too, so a decision, a cancel and the
 * expiry sweep never deadlock one another.
 */
export class ApprovalStore {
  constructor(private readonly db: Db) {}

  /**
   * Records the call as `pending` and opens its approval, in one transaction.
   * Only the worker holding the run's lease may: anyone else gets
   * RunLeaseLostError and nothing is written.
   */
  async open(
    call: StartToolCallInput & { inputHash: string },
    approval: { summary: string; ttlHours: number },
    owner: string,
  ): Promise<{ call: ToolCallRecord; approval: ApprovalRecord }> {
    return this.db.tx(async (client) => {
      // The run first, then its approval. A cancel that arrives meanwhile
      // waits for this, then expires the approval with the run's others.
      await client.query('SELECT 1 FROM runs WHERE id = $1 FOR UPDATE', [call.runId]);
      const recorded = await insertToolCall(client, { ...call, status: 'pending' }, owner);
      const { rows } = await client.query<ApprovalRow>(
        `INSERT INTO approvals (id, run_id, tool_call_id, summary, input_hash, expires_at)
         VALUES ($1, $2, $3, $4, $5, now() + make_interval(hours => $6))
         RETURNING *`,
        [
          randomUUID(),
          call.runId,
          recorded.id,
          approval.summary,
          call.inputHash,
          approval.ttlHours,
        ],
      );
      const opened = toApproval(rows[0]!);
      await client.query('UPDATE tool_calls SET approval_id = $2 WHERE id = $1', [
        recorded.id,
        opened.id,
      ]);
      return { call: { ...recorded, approvalId: opened.id }, approval: opened };
    });
  }

  async get(id: string): Promise<ApprovalView | null> {
    if (!UUID.test(id)) return null;
    return viewIn(this.db, id);
  }

  /** The run's approvals, oldest first. */
  async forRun(runId: string): Promise<ApprovalRecord[]> {
    if (!UUID.test(runId)) return [];
    const { rows } = await this.db.query<ApprovalRow>(
      'SELECT * FROM approvals WHERE run_id = $1 ORDER BY requested_at, id',
      [runId],
    );
    return rows.map(toApproval);
  }

  /** Newest first. `createdBy` limits the list to approvals on agents that person created. */
  async list(
    opts: { status?: ApprovalStatus; createdBy?: string; limit?: number; offset?: number } = {},
  ): Promise<{ items: ApprovalView[]; total: number }> {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), MAX_PAGE);
    const offset = Math.max(opts.offset ?? 0, 0);
    const where = `($1::text IS NULL OR a.status = $1::text)
               AND ($2::text IS NULL OR ag.created_by = $2::text)`;
    const filters = [opts.status ?? null, opts.createdBy ?? null];
    const [page, count] = await Promise.all([
      this.db.query<ApprovalViewRow>(
        `${VIEW} WHERE ${where} ORDER BY a.requested_at DESC, a.id LIMIT $3 OFFSET $4`,
        [...filters, limit, offset],
      ),
      this.db.query<{ total: string }>(
        `SELECT count(*)::text AS total
           FROM approvals a
           JOIN runs r ON r.id = a.run_id
           JOIN agents ag ON ag.id = r.agent_id
          WHERE ${where}`,
        filters,
      ),
    ]);
    return { items: page.rows.map(toView), total: Number(count.rows[0]!.total) };
  }

  /**
   * Records a person's decision. An approved call stays `pending` for the
   * loop to run; a denied one is finished `denied` with what the model is
   * told. Once none of the run's approvals is pending, a run parked on them
   * goes back to `queued` and `resumed` is true: the caller queues it.
   *
   * Refused with ApprovalNotPendingError when the approval was already
   * decided, is past its expiry (status `expired`; the sweep records it), or
   * its run was cancelled or has ended (status `expired`: nothing would run it).
   */
  async decide(
    id: string,
    d: { decision: 'approve' | 'deny'; actor: string; reason?: string | null },
  ): Promise<{ approval: ApprovalView; resumed: boolean }> {
    if (!UUID.test(id)) throw new ApprovalNotFoundError(id);
    return this.db.tx(async (client) => {
      // run_id never changes, so it can be read before anything is locked.
      const ref = await client.query<{ run_id: string }>(
        'SELECT run_id FROM approvals WHERE id = $1',
        [id],
      );
      if (!ref.rows[0]) throw new ApprovalNotFoundError(id);
      const runId = ref.rows[0].run_id;
      const run = await client.query<{ status: RunStatus; cancel_requested: boolean }>(
        'SELECT status, cancel_requested FROM runs WHERE id = $1 FOR UPDATE',
        [runId],
      );
      const locked = await client.query<{
        status: ApprovalStatus;
        overdue: boolean;
        tool_call_id: string;
      }>(
        `SELECT status, expires_at <= now() AS overdue, tool_call_id
           FROM approvals WHERE id = $1 FOR UPDATE`,
        [id],
      );
      const current = locked.rows[0];
      const parent = run.rows[0];
      // Gone with its run since run_id was read.
      if (!current || !parent) throw new ApprovalNotFoundError(id);
      if (current.status !== 'pending') throw new ApprovalNotPendingError(id, current.status);
      if (current.overdue || parent.cancel_requested || TERMINAL_RUN_STATUSES.has(parent.status)) {
        throw new ApprovalNotPendingError(id, 'expired');
      }

      const reason = d.reason?.trim() ? d.reason : null;
      await client.query(
        `UPDATE approvals SET status = $2, decided_by = $3, decided_at = now(), reason = $4
          WHERE id = $1`,
        [id, d.decision === 'approve' ? 'approved' : 'denied', d.actor, reason],
      );
      if (d.decision === 'deny') {
        const message = reason
          ? `A person denied this call. Reason: ${reason}`
          : 'A person denied this call.';
        await client.query(
          `UPDATE tool_calls SET status = 'denied', error = $2::jsonb, finished_at = now()
            WHERE id = $1 AND status = 'pending'`,
          [current.tool_call_id, JSON.stringify({ code: 'APPROVAL_DENIED', message })],
        );
      }
      const resumed = await client.query(
        `UPDATE runs SET status = 'queued', updated_at = now()
          WHERE id = $1 AND status = 'waiting_approval'
            AND NOT EXISTS (SELECT 1 FROM approvals WHERE run_id = $1 AND status = 'pending')
          RETURNING id`,
        [runId],
      );
      return { approval: (await viewIn(client, id))!, resumed: resumed.rows.length > 0 };
    });
  }

  /**
   * Expires overdue approvals and finishes their calls `expired`. Returns the
   * ids of the runs this moved back to `queued`: those parked on them with
   * nothing left pending. A run another transaction holds is left for the
   * next sweep.
   */
  async expireDue(): Promise<string[]> {
    return this.db.tx(async (client) => {
      const due = await client.query<{ id: string }>(
        `SELECT id FROM runs
          WHERE id IN (SELECT run_id FROM approvals WHERE status = 'pending' AND expires_at <= now())
          FOR UPDATE SKIP LOCKED`,
      );
      const touched = await expirePendingApprovals(
        client,
        due.rows.map((r) => r.id),
        true,
      );
      if (touched.length === 0) return [];
      const { rows } = await client.query<{ id: string }>(
        `UPDATE runs SET status = 'queued', updated_at = now()
          WHERE id = ANY($1::uuid[]) AND status = 'waiting_approval'
            AND NOT EXISTS (
              SELECT 1 FROM approvals WHERE run_id = runs.id AND status = 'pending')
          RETURNING id`,
        [touched],
      );
      return rows.map((r) => r.id).sort();
    });
  }
}
