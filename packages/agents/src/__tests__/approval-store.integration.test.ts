import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { AgentStore } from '../agent-store.js';
import {
  ApprovalNotFoundError,
  ApprovalNotPendingError,
  ApprovalStore,
} from '../approval-store.js';
import type { AgentDefinition } from '../definition.js';
import { runMigrations } from '../migrate.js';
import { RunLeaseLostError, RunStore, type RunRecord, type RunStatus } from '../run-store.js';
import { hashToolInput } from '../tool-input-hash.js';
import {
  createTestDatabase,
  DATABASE_TEST_URL,
  MIGRATIONS_DIR,
  type TestDatabase,
} from './test-db.js';

const definition: AgentDefinition = {
  instructions: 'Record which team owns a service.',
  model: 'gemini',
  limits: { maxSteps: 10, maxTokens: 100_000, timeoutSeconds: 300, dailyTokens: 1_000_000 },
  grants: { services: { graph: { read: 'allow', write: 'ask', delete: 'off' } }, tools: {} },
  output: { schema: null },
};

const WORKER = 'worker-a';
const HOUR = 3_600_000;
const approve = { decision: 'approve' as const, actor: 'author@example.com' };

describe.skipIf(!DATABASE_TEST_URL)('ApprovalStore — Postgres integration', () => {
  let database: TestDatabase;
  let runs: RunStore;
  let approvals: ApprovalStore;
  let agentId: string;
  let otherAgentId: string;

  beforeAll(async () => {
    database = await createTestDatabase();
    await runMigrations({ db: database.db, dir: MIGRATIONS_DIR });
    runs = new RunStore(database.db);
    approvals = new ApprovalStore(database.db);
    const agents = new AgentStore(database.db);
    agentId = (
      await agents.create({
        slug: 'owners',
        name: 'Owners',
        definition,
        actor: 'author@example.com',
      })
    ).id;
    otherAgentId = (
      await agents.create({
        slug: 'labels',
        name: 'Labels',
        definition,
        actor: 'someone@example.com',
      })
    ).id;
  });

  afterAll(async () => {
    await database.drop();
  });

  beforeEach(async () => {
    await database.db.query('DELETE FROM runs');
  });

  /** A run a worker holds, as the loop has it when a call must ask. */
  const heldRun = async (agent = agentId): Promise<RunRecord> => {
    const run = await runs.create({
      agentId: agent,
      agentVersion: 1,
      definition,
      triggerKind: 'manual',
      triggeredBy: 'member@example.com',
      mode: 'task',
      input: { text: 'Record the owner of payments-api.' },
      messages: [{ role: 'user', content: 'Record the owner of payments-api.' }],
    });
    return (await runs.claim(run.id, WORKER, 60))!;
  };

  const askCall = (runId: string, callId: string, input: unknown = { entity: callId }) => ({
    runId,
    callId,
    messageSeq: 1,
    toolId: 'graph.set_owner',
    service: 'graph',
    effect: 'write' as const,
    policy: 'ask' as const,
    decision: 'ask' as const,
    status: 'pending' as const,
    input,
    inputHash: hashToolInput(input),
  });

  const openOn = (runId: string, callId: string) =>
    approvals.open(
      askCall(runId, callId),
      { summary: `graph.set_owner ${callId}`, ttlHours: 24 },
      WORKER,
    );

  /** A run parked on two approvals in one step. */
  const parkedOnTwo = async () => {
    const run = await heldRun();
    const first = await openOn(run.id, 'call_1');
    const second = await openOn(run.id, 'call_2');
    expect(await runs.waitForApproval(run.id, WORKER)).toMatchObject({
      status: 'waiting_approval',
    });
    return { run, first: first.approval, second: second.approval };
  };

  const makeOverdue = (ids: string[]) =>
    database.db.query(
      `UPDATE approvals SET expires_at = now() - interval '1 second' WHERE id = ANY($1::uuid[])`,
      [ids],
    );

  const statusOf = async (runId: string) => (await runs.get(runId))!.status;

  it('records a pending call and its approval together', async () => {
    const run = await heldRun();
    const input = { entity: 'payments-api', team: 'payments' };
    const { call, approval } = await approvals.open(
      askCall(run.id, 'call_1', input),
      { summary: 'graph.set_owner {"entity":"payments-api","team":"payments"}', ttlHours: 24 },
      WORKER,
    );

    expect(call).toMatchObject({
      runId: run.id,
      callId: 'call_1',
      decision: 'ask',
      status: 'pending',
      finishedAt: null,
      inputHash: hashToolInput(input),
      approvalId: approval.id,
    });
    expect(approval).toMatchObject({
      runId: run.id,
      toolCallId: call.id,
      summary: 'graph.set_owner {"entity":"payments-api","team":"payments"}',
      inputHash: hashToolInput(input),
      status: 'pending',
      decidedBy: null,
      decidedAt: null,
      reason: null,
    });
    expect(Date.parse(approval.expiresAt) - Date.parse(approval.requestedAt)).toBe(24 * HOUR);

    expect(await runs.listToolCalls(run.id)).toEqual([
      { ...call, approval: { status: 'pending', decidedBy: null, decidedAt: null, reason: null } },
    ]);
    expect(await approvals.forRun(run.id)).toEqual([approval]);
    expect(await approvals.get(approval.id)).toEqual({
      ...approval,
      agentId,
      agentName: 'Owners',
      agentCreatedBy: 'author@example.com',
      toolId: 'graph.set_owner',
      service: 'graph',
      effect: 'write',
      input,
    });
    expect(await approvals.get(randomUUID())).toBeNull();
    expect(await approvals.get('not-a-uuid')).toBeNull();
    expect(await approvals.forRun('not-a-uuid')).toEqual([]);
  });

  it('refuses to open an approval without the run’s lease', async () => {
    const run = await heldRun();
    await expect(
      approvals.open(askCall(run.id, 'call_1'), { summary: 's', ttlHours: 24 }, 'worker-b'),
    ).rejects.toBeInstanceOf(RunLeaseLostError);
    expect(await runs.listToolCalls(run.id)).toEqual([]);
    expect(await approvals.forRun(run.id)).toEqual([]);
  });

  it('resumes the run once every approval of the step is decided', async () => {
    const { run, first, second } = await parkedOnTwo();

    const one = await approvals.decide(first.id, approve);
    expect(one.resumed).toBe(false);
    expect(one.approval).toMatchObject({
      id: first.id,
      status: 'approved',
      decidedBy: 'author@example.com',
      reason: null,
      agentId,
      toolId: 'graph.set_owner',
    });
    expect(one.approval.decidedAt).not.toBeNull();
    expect(await statusOf(run.id)).toBe('waiting_approval');

    const two = await approvals.decide(second.id, {
      decision: 'approve',
      actor: 'admin@example.com',
    });
    expect(two).toMatchObject({
      resumed: true,
      approval: { status: 'approved', decidedBy: 'admin@example.com' },
    });
    expect(await statusOf(run.id)).toBe('queued');
    // An approved call has not run yet: it stays pending for the loop.
    expect((await runs.listToolCalls(run.id)).map((c) => [c.callId, c.status])).toEqual([
      ['call_1', 'pending'],
      ['call_2', 'pending'],
    ]);
  });

  it('gives the model a denial with its reason', async () => {
    const { run, first, second } = await parkedOnTwo();

    const plain = await approvals.decide(first.id, {
      decision: 'deny',
      actor: 'author@example.com',
    });
    expect(plain).toMatchObject({ resumed: false, approval: { status: 'denied', reason: null } });

    const reasoned = await approvals.decide(second.id, {
      decision: 'deny',
      actor: 'author@example.com',
      reason: 'Not during the freeze.',
    });
    expect(reasoned).toMatchObject({
      resumed: true,
      approval: {
        status: 'denied',
        decidedBy: 'author@example.com',
        reason: 'Not during the freeze.',
      },
    });

    const [a, b] = await runs.listToolCalls(run.id);
    expect(a).toMatchObject({
      callId: 'call_1',
      status: 'denied',
      error: { code: 'APPROVAL_DENIED', message: 'A person denied this call.' },
    });
    expect(b).toMatchObject({
      callId: 'call_2',
      status: 'denied',
      error: {
        code: 'APPROVAL_DENIED',
        message: 'A person denied this call. Reason: Not during the freeze.',
      },
    });
    expect(b!.finishedAt).not.toBeNull();
    expect(await statusOf(run.id)).toBe('queued');
  });

  it('lists each call with its approval’s decision', async () => {
    const { run, first, second } = await parkedOnTwo();
    await approvals.decide(first.id, approve);
    await approvals.decide(second.id, {
      decision: 'deny',
      actor: 'approver@example.com',
      reason: 'Not this team.',
    });
    const [approved, denied] = await runs.listToolCalls(run.id);
    expect(approved!.approval).toEqual({
      status: 'approved',
      decidedBy: 'author@example.com',
      decidedAt: expect.any(String),
      reason: null,
    });
    expect(denied!.approval).toEqual({
      status: 'denied',
      decidedBy: 'approver@example.com',
      decidedAt: expect.any(String),
      reason: 'Not this team.',
    });
    expect(Date.parse(approved!.approval!.decidedAt!)).not.toBeNaN();

    // A call that did not ask has no approval.
    const allowed = await heldRun();
    await runs.startToolCall(
      { ...askCall(allowed.id, 'call_1'), policy: 'allow', decision: 'allow', status: 'executing' },
      WORKER,
    );
    expect((await runs.listToolCalls(allowed.id))[0]!.approval).toBeNull();
  });

  it('lets only one of two simultaneous decisions stand', async () => {
    const run = await heldRun();
    const { approval } = await openOn(run.id, 'call_1');
    await runs.waitForApproval(run.id, WORKER);

    // Hold the run's row until both decisions, each on its own connection, are
    // waiting for it, so the two really race.
    let racing!: Promise<PromiseSettledResult<Awaited<ReturnType<ApprovalStore['decide']>>>[]>;
    await database.db.tx(async (gate) => {
      await gate.query('SELECT 1 FROM runs WHERE id = $1 FOR UPDATE', [run.id]);
      racing = Promise.allSettled([
        approvals.decide(approval.id, { decision: 'approve', actor: 'a@example.com' }),
        approvals.decide(approval.id, { decision: 'deny', actor: 'b@example.com' }),
      ]);
      await waitForLockWaiters(database, 2);
    });
    const settled = await racing;

    const won = settled.filter((r) => r.status === 'fulfilled');
    expect(won).toHaveLength(1);
    const lost = settled.find((r) => r.status === 'rejected')!;
    expect(lost.reason).toBeInstanceOf(ApprovalNotPendingError);

    const stored = (await approvals.get(approval.id))!;
    expect(['approved', 'denied']).toContain(stored.status);
    expect((lost.reason as ApprovalNotPendingError).status).toBe(stored.status);
    expect(won[0]!.value).toEqual({ approval: stored, resumed: true });
  });

  it('refuses a decision on an approval that expired or whose run was cancelled', async () => {
    const refusal = async (id: string) => {
      const err = await approvals.decide(id, approve).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(ApprovalNotPendingError);
      return (err as ApprovalNotPendingError).status;
    };

    // Overdue but not yet swept: refused, and nothing is written.
    const late = await heldRun();
    const { approval: overdue } = await openOn(late.id, 'call_1');
    await runs.waitForApproval(late.id, WORKER);
    await makeOverdue([overdue.id]);
    expect(await refusal(overdue.id)).toBe('expired');
    expect((await approvals.get(overdue.id))!.status).toBe('pending');
    expect(await statusOf(late.id)).toBe('waiting_approval');

    // Cancelled while parked: the cancel expired it.
    const parked = await heldRun();
    const { approval: onParked } = await openOn(parked.id, 'call_1');
    await runs.waitForApproval(parked.id, WORKER);
    await runs.requestCancel(parked.id);
    expect(await refusal(onParked.id)).toBe('expired');

    // The worker ended the run cancelled before it parked: ending it expired the approval.
    const ended = await heldRun();
    const { approval: onEnded } = await openOn(ended.id, 'call_1');
    await runs.finish(ended.id, { status: 'cancelled' }, WORKER);
    expect(await refusal(onEnded.id)).toBe('expired');
    expect((await runs.listToolCalls(ended.id))[0]!.status).toBe('expired');

    // Already decided.
    const decided = await heldRun();
    const { approval: once } = await openOn(decided.id, 'call_1');
    await approvals.decide(once.id, approve);
    expect(await refusal(once.id)).toBe('approved');

    await expect(approvals.decide(randomUUID(), approve)).rejects.toBeInstanceOf(
      ApprovalNotFoundError,
    );
    await expect(approvals.decide('not-a-uuid', approve)).rejects.toBeInstanceOf(
      ApprovalNotFoundError,
    );
  });

  it('expires overdue approvals and resumes their runs', async () => {
    // Parked on one overdue approval: expired, and the run resumes.
    const lone = await heldRun();
    const { approval: loneApproval } = await openOn(lone.id, 'call_1');
    await runs.waitForApproval(lone.id, WORKER);
    // Parked on one overdue and one current approval: it keeps waiting.
    const mixed = await heldRun();
    const { approval: mixedOverdue } = await openOn(mixed.id, 'call_1');
    await openOn(mixed.id, 'call_2');
    await runs.waitForApproval(mixed.id, WORKER);
    // Not parked yet: the approval expires; the run is its worker's.
    const busy = await heldRun();
    const { approval: busyApproval } = await openOn(busy.id, 'call_1');
    await makeOverdue([loneApproval.id, mixedOverdue.id, busyApproval.id]);

    expect(await approvals.expireDue()).toEqual([lone.id]);

    const expired = (await approvals.get(loneApproval.id))!;
    expect(expired).toMatchObject({ status: 'expired', decidedBy: null, reason: null });
    expect(expired.decidedAt).not.toBeNull();
    const [call] = await runs.listToolCalls(lone.id);
    expect(call).toMatchObject({
      status: 'expired',
      error: { code: 'APPROVAL_EXPIRED', message: 'No one decided on this call in time.' },
    });
    expect(call!.finishedAt).not.toBeNull();
    expect(await statusOf(lone.id)).toBe('queued');

    expect((await approvals.forRun(mixed.id)).map((a) => a.status)).toEqual(['expired', 'pending']);
    expect(await statusOf(mixed.id)).toBe('waiting_approval');

    expect((await approvals.get(busyApproval.id))!.status).toBe('expired');
    expect(await statusOf(busy.id)).toBe('running');

    expect(await approvals.expireDue()).toEqual([]);
  });

  it('leaves a run another transaction holds to the next sweep', async () => {
    const run = await heldRun();
    const { approval } = await openOn(run.id, 'call_1');
    await runs.waitForApproval(run.id, WORKER);
    await makeOverdue([approval.id]);

    await database.db.tx(async (holder) => {
      await holder.query('SELECT 1 FROM runs WHERE id = $1 FOR UPDATE', [run.id]);
      expect(await approvals.expireDue()).toEqual([]);
    });
    expect((await approvals.get(approval.id))!.status).toBe('pending');

    expect(await approvals.expireDue()).toEqual([run.id]);
    expect((await approvals.get(approval.id))!.status).toBe('expired');
  });

  it('expires a cancelled run’s pending approvals', async () => {
    const { run, first, second } = await parkedOnTwo();
    await approvals.decide(first.id, approve);

    expect(await runs.requestCancel(run.id)).toMatchObject({ status: 'cancelled' });
    // A decision already made stands; the approval still waiting expires.
    expect((await approvals.get(first.id))!.status).toBe('approved');
    const expired = (await approvals.get(second.id))!;
    expect(expired.status).toBe('expired');
    expect(expired.decidedAt).not.toBeNull();
    // Nothing will run the approved call either.
    const calls = await runs.listToolCalls(run.id);
    expect(calls.map((c) => c.status)).toEqual(['failed', 'expired']);
    expect(calls[1]).toMatchObject({
      error: { code: 'APPROVAL_EXPIRED', message: 'No one decided on this call in time.' },
    });

    // A run its worker still holds is only flagged; its approvals expire all the same.
    const running = await heldRun();
    const { approval } = await openOn(running.id, 'call_1');
    expect(await runs.requestCancel(running.id)).toMatchObject({
      status: 'running',
      cancelRequested: true,
    });
    expect((await approvals.get(approval.id))!.status).toBe('expired');
  });

  // When a run ends, by any path, none of its approvals and none of its calls
  // stays pending: in each case below, one call of the step was approved but
  // has not run, and the other still waits for a person.
  const RUN_ENDED = { code: 'RUN_ENDED', message: 'The run ended before this call ran.' };
  const setRun = (runId: string, assignments: string) =>
    database.db.query(`UPDATE runs SET ${assignments} WHERE id = $1`, [runId]);
  const endings: { path: string; status: RunStatus; end: (run: RunRecord) => Promise<unknown> }[] =
    [
      {
        path: 'finish',
        status: 'failed',
        end: (run) =>
          runs.finish(
            run.id,
            { status: 'failed', error: { code: 'MODEL_ERROR', message: 'The model failed.' } },
            WORKER,
          ),
      },
      {
        path: 'cancelAbandoned',
        status: 'cancelled',
        end: async (run) => {
          await setRun(
            run.id,
            `cancel_requested = true, lease_expires_at = now() - interval '1 second'`,
          );
          await runs.cancelAbandoned();
        },
      },
      {
        path: 'failStalled',
        status: 'failed',
        end: async (run) => {
          await setRun(run.id, `updated_at = now() - interval '1 hour'`);
          await runs.failStalled();
        },
      },
      {
        path: 'requestCancel',
        status: 'cancelled',
        end: async (run) => {
          await runs.waitForApproval(run.id, WORKER);
          await runs.requestCancel(run.id);
        },
      },
      {
        path: 'waitForApproval',
        status: 'cancelled',
        end: async (run) => {
          await setRun(run.id, 'cancel_requested = true');
          await runs.waitForApproval(run.id, WORKER);
        },
      },
      {
        path: 'waitForInput',
        status: 'cancelled',
        end: async (run) => {
          await setRun(run.id, 'cancel_requested = true');
          await runs.waitForInput(run.id, WORKER);
        },
      },
      {
        path: 'closeIdleChats',
        status: 'succeeded',
        end: async (run) => {
          await setRun(
            run.id,
            `status = 'waiting_input', mode = 'chat', lease_owner = NULL,
             lease_expires_at = NULL, updated_at = now() - interval '2 hours'`,
          );
          await runs.closeIdleChats(60);
        },
      },
    ];

  for (const { path, status, end } of endings) {
    it(`leaves nothing of a run pending once it ends: ${path}`, async () => {
      const run = await heldRun();
      const { approval: approved } = await openOn(run.id, 'call_1');
      const { approval: waiting } = await openOn(run.id, 'call_2');
      await approvals.decide(approved.id, approve);

      await end(run);

      expect(await statusOf(run.id)).toBe(status);
      const [ran, asked] = await runs.listToolCalls(run.id);
      expect(ran).toMatchObject({
        status: 'failed',
        error: RUN_ENDED,
        finishedAt: expect.any(String),
        approval: { status: 'approved', decidedBy: 'author@example.com' },
      });
      expect(asked).toMatchObject({
        status: 'expired',
        error: { code: 'APPROVAL_EXPIRED' },
        finishedAt: expect.any(String),
        approval: { status: 'expired', decidedAt: expect.any(String) },
      });
      expect((await approvals.get(waiting.id))!.status).toBe('expired');
    });
  }

  it('finishes the approved calls of a queued run that is cancelled', async () => {
    const { run, first, second } = await parkedOnTwo();
    await approvals.decide(first.id, approve);
    await approvals.decide(second.id, approve);
    expect(await statusOf(run.id)).toBe('queued');

    expect(await runs.requestCancel(run.id)).toMatchObject({ status: 'cancelled' });
    const calls = await runs.listToolCalls(run.id);
    expect(calls.map((c) => [c.status, c.error])).toEqual([
      ['failed', RUN_ENDED],
      ['failed', RUN_ENDED],
    ]);
  });

  it('lists approvals newest first, and only those on agents a person created when asked', async () => {
    const mine = await heldRun(agentId);
    const theirs = await heldRun(otherAgentId);
    const { approval: oldest } = await openOn(mine.id, 'call_1');
    const { approval: middle } = await openOn(theirs.id, 'call_1');
    const { approval: newest } = await openOn(mine.id, 'call_2');
    await approvals.decide(oldest.id, approve);

    const all = await approvals.list();
    expect(all.total).toBe(3);
    expect(all.items.map((a) => a.id)).toEqual([newest.id, middle.id, oldest.id]);
    expect(all.items[1]).toMatchObject({
      agentId: otherAgentId,
      agentName: 'Labels',
      agentCreatedBy: 'someone@example.com',
      toolId: 'graph.set_owner',
    });

    const ids = (page: { items: { id: string }[] }) => page.items.map((a) => a.id);
    expect(ids(await approvals.list({ status: 'pending' }))).toEqual([newest.id, middle.id]);
    expect(ids(await approvals.list({ createdBy: 'author@example.com' }))).toEqual([
      newest.id,
      oldest.id,
    ]);
    const minePending = await approvals.list({
      status: 'pending',
      createdBy: 'author@example.com',
    });
    expect(minePending).toMatchObject({ total: 1 });
    expect(ids(minePending)).toEqual([newest.id]);
    expect(await approvals.list({ createdBy: 'nobody@example.com' })).toEqual({
      items: [],
      total: 0,
    });

    const page = await approvals.list({ limit: 1, offset: 1 });
    expect(page.total).toBe(3);
    expect(ids(page)).toEqual([middle.id]);
  });
});

/** Waits until `count` sessions of this database are blocked on a lock. */
async function waitForLockWaiters(database: TestDatabase, count: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const { rows } = await database.db.query<{ waiting: number }>(
      `SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    if (rows[0]!.waiting >= count) return;
    if (Date.now() > deadline) throw new Error(`Only ${rows[0]!.waiting} sessions are waiting`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
