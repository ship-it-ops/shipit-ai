import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomBytes } from 'node:crypto';
import {
  AgentStore,
  ApprovalStore,
  RunStore,
  RunTokens,
  hashToolInput,
  type AgentDefinition,
  type RunEvent,
  type RunRecord,
  type RunWritePolicy,
} from '@shipit-ai/agents';
import {
  createMigratedTestDatabase,
  DATABASE_TEST_URL,
  type TestDatabase,
} from '@shipit-ai/agents/testing';
import { AgentLoop, type AgentLoopOptions } from '../loop/agent-loop.js';
import type { RunnerTool } from '../tools/runner-tool.js';
import { graphWriteTools } from '../tools/graph-write-tools.js';
import { ModelCallError } from '../model/model-client.js';
import { userMessage } from '../model/messages.js';
import {
  MODEL,
  ScriptedModel,
  answer,
  callTools,
  definition,
  fakeTool,
  toolCallMessage,
  toolResults,
  type FakeTool,
} from './helpers/loop-fixtures.js';

const CEILINGS = { maxSteps: 25, maxTokens: 400_000, timeoutSeconds: 900, dailyTokens: 4_000_000 };

describe.skipIf(!DATABASE_TEST_URL)('AgentLoop — Postgres integration', () => {
  let database: TestDatabase;
  let runs: RunStore;
  let approvals: ApprovalStore;
  let agentId: string;

  beforeAll(async () => {
    database = await createMigratedTestDatabase();
    runs = new RunStore(database.db);
    approvals = new ApprovalStore(database.db);
    const agent = await new AgentStore(database.db).create({
      slug: 'owners',
      name: 'Owners',
      definition: definition(),
      actor: 'admin@example.com',
    });
    agentId = agent.id;
  });

  afterAll(async () => {
    await database.drop();
  });

  beforeEach(async () => {
    await database.db.query('DELETE FROM runs');
    await database.db.query('DELETE FROM agent_usage_daily');
  });

  const createRun = (
    extra: {
      definition?: AgentDefinition;
      mode?: 'task' | 'chat';
      text?: string;
      writePolicy?: RunWritePolicy;
    } = {},
  ) =>
    runs.create({
      agentId,
      agentVersion: 1,
      definition: extra.definition ?? definition(),
      triggerKind: 'manual',
      triggeredBy: 'member@example.com',
      mode: extra.mode ?? 'task',
      ...(extra.writePolicy ? { writePolicy: extra.writePolicy } : {}),
      input: { text: extra.text ?? 'Who owns payments-api?' },
      messages: [userMessage(extra.text ?? 'Who owns payments-api?')],
    });

  function loop(model: ScriptedModel, tools: RunnerTool[], extra: Partial<AgentLoopOptions> = {}) {
    const events: RunEvent[] = [];
    const instance = new AgentLoop({
      runs,
      model,
      tools,
      models: [MODEL],
      ceilings: CEILINGS,
      toolResultChars: 50_000,
      approvals,
      approvalTtlHours: 24,
      owner: 'worker-test',
      renewEveryMs: 20,
      publish: (e) => events.push(e),
      ...extra,
    });
    return { instance, events };
  }

  const reload = async (id: string): Promise<RunRecord> => (await runs.get(id))!;

  it('answers without tools: one step, the answer as output, usage recorded', async () => {
    const run = await createRun();
    const model = new ScriptedModel([answer('team-payments owns it.', { input: 120, output: 30 })]);
    const { instance, events } = loop(model, []);
    expect(await instance.process(run.id)).toBe('finished');

    expect(await reload(run.id)).toMatchObject({
      status: 'succeeded',
      output: { text: 'team-payments owns it.' },
      steps: 1,
      inputTokens: 120,
      outputTokens: 30,
    });
    expect((await runs.listMessages(run.id)).map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(model.requests[0]).toMatchObject({
      model: MODEL,
      instructions: 'Answer ownership questions using the tools.',
    });
    expect(events.at(-1)).toEqual({ runId: run.id, status: 'succeeded' });
  });

  it('reports a finished run to onRunFinished', async () => {
    const script = [
      answer('done'),
      () => {
        throw new ModelCallError('MODEL_ERROR', 'boom');
      },
    ];
    for (const [i, status] of (['succeeded', 'failed'] as const).entries()) {
      const run = await createRun();
      const finished: RunRecord[] = [];
      let publishedByThen: RunEvent | undefined;
      const { instance, events } = loop(new ScriptedModel([script[i]!]), [], {
        onRunFinished: (done) => {
          finished.push(done);
          publishedByThen = events.at(-1);
        },
      });
      await instance.process(run.id);

      expect(finished).toEqual([await reload(run.id)]);
      expect(finished[0]!.status).toBe(status);
      expect(publishedByThen).toEqual({ runId: run.id, status });
    }
  });

  it('does not report a chat turn that parks', async () => {
    const run = await createRun({ mode: 'chat' });
    const finished: RunRecord[] = [];
    const { instance } = loop(new ScriptedModel([answer('ok')]), [], {
      onRunFinished: (done) => finished.push(done),
    });

    expect(await instance.process(run.id)).toBe('waiting');
    expect(finished).toEqual([]);
  });

  it('carries on when onRunFinished throws, and says so', async () => {
    const run = await createRun();
    const logged: string[] = [];
    const { instance } = loop(new ScriptedModel([answer('ok')]), [], {
      log: (message) => logged.push(message),
      onRunFinished: () => {
        throw new Error('the sweep is broken');
      },
    });

    expect(await instance.process(run.id)).toBe('finished');
    expect((await reload(run.id)).status).toBe('succeeded');
    expect(logged).toEqual([`run ${run.id}: onRunFinished failed: the sweep is broken`]);
  });

  it('runs an allowed tool, hands the result back, then answers', async () => {
    const run = await createRun();
    const owners = fakeTool('graph.find_owners', 'read');
    const model = new ScriptedModel([
      callTools([{ callId: 'c1', name: 'graph__find_owners', input: { q: 'payments-api' } }]),
      answer('team-payments'),
    ]);
    const { instance } = loop(model, [owners]);
    await instance.process(run.id);

    expect(owners.calls).toEqual([{ q: 'payments-api' }]);
    const messages = await runs.listMessages(run.id);
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(toolResults(messages)).toEqual([
      {
        type: 'tool-result',
        toolCallId: 'c1',
        toolName: 'graph__find_owners',
        output: { type: 'json', value: { answer: 'payments-api' } },
      },
    ]);
    // The provider metadata the model sent is replayed on the next step.
    expect(JSON.stringify(model.requests[1]!.messages)).toContain('sig-c1');
    expect(model.requests[0]!.tools.map((t) => t.name)).toEqual(['graph__find_owners']);
    expect(await runs.listToolCalls(run.id)).toEqual([
      expect.objectContaining({
        callId: 'c1',
        toolId: 'graph.find_owners',
        service: 'graph',
        effect: 'read',
        policy: 'allow',
        decision: 'allow',
        status: 'succeeded',
        input: { q: 'payments-api' },
        output: { answer: 'payments-api' },
      }),
    ]);
    expect((await reload(run.id)).status).toBe('succeeded');
  });

  it('denies a tool the model invented, tells it so, and carries on', async () => {
    const run = await createRun();
    const model = new ScriptedModel([
      callTools([{ callId: 'c1', name: 'graph__drop_database', input: {} }]),
      answer('I cannot do that.'),
    ]);
    const { instance } = loop(model, [fakeTool('graph.find_owners', 'read')]);
    await instance.process(run.id);

    expect(toolResults(await runs.listMessages(run.id))[0]!.output.value).toEqual({
      error: { code: 'UNKNOWN_TOOL', message: expect.stringContaining('graph__drop_database') },
    });
    expect(await runs.listToolCalls(run.id)).toEqual([
      expect.objectContaining({
        toolId: 'graph__drop_database',
        decision: 'deny',
        status: 'denied',
        policy: 'off',
      }),
    ]);
    expect((await reload(run.id)).status).toBe('succeeded');
  });

  it('returns invalid input to the model as an error naming the problem, without running the tool', async () => {
    const run = await createRun();
    const owners = fakeTool('graph.find_owners', 'read');
    const model = new ScriptedModel([
      callTools([{ callId: 'c1', name: 'graph__find_owners', input: { q: 42 } }]),
      answer('Sorry.'),
    ]);
    await loop(model, [owners]).instance.process(run.id);

    expect(owners.calls).toEqual([]);
    expect(toolResults(await runs.listMessages(run.id))[0]!.output.value).toEqual({
      error: { code: 'INVALID_INPUT', message: 'q: expected a string' },
    });
    expect((await runs.listToolCalls(run.id))[0]).toMatchObject({ status: 'failed' });
  });

  it('records a tool that throws as a failed call and lets the model see the error', async () => {
    const run = await createRun();
    const broken = fakeTool('graph.find_owners', 'read', {
      result: () => {
        throw new Error('Neo4j unavailable');
      },
    });
    const model = new ScriptedModel([
      callTools([{ callId: 'c1', name: 'graph__find_owners', input: { q: 'x' } }]),
      answer('The graph is down.'),
    ]);
    await loop(model, [broken]).instance.process(run.id);

    expect(toolResults(await runs.listMessages(run.id))[0]!.output.value).toEqual({
      error: { code: 'TOOL_ERROR', message: 'Neo4j unavailable' },
    });
    expect((await runs.listToolCalls(run.id))[0]).toMatchObject({
      status: 'failed',
      error: { code: 'TOOL_ERROR', message: 'Neo4j unavailable' },
    });
    expect((await reload(run.id)).status).toBe('succeeded');
  });

  it('runs reads in parallel and appends every result in call order', async () => {
    const run = await createRun();
    const slow = fakeTool('graph.slow', 'read', { delayMs: 80 });
    const fast = fakeTool('graph.fast', 'read', { delayMs: 5 });
    const model = new ScriptedModel([
      callTools([
        { callId: 'c1', name: 'graph__slow', input: { q: 'a' } },
        { callId: 'c2', name: 'graph__fast', input: { q: 'b' } },
      ]),
      answer('done'),
    ]);
    await loop(model, [slow, fast]).instance.process(run.id);

    // The fast read started before the slow one finished.
    expect(fast.spans[0]![0]).toBeLessThan(slow.spans[0]![1]);
    const messages = await runs.listMessages(run.id);
    expect(messages.filter((m) => m.role === 'tool')).toHaveLength(1);
    expect(toolResults(messages).map((r) => r.toolCallId)).toEqual(['c1', 'c2']);
  });

  it('runs writes one at a time', async () => {
    const run = await createRun();
    const first = fakeTool('gh.comment', 'write', { delayMs: 40 });
    const second = fakeTool('gh.add_labels', 'write', { delayMs: 5 });
    const model = new ScriptedModel([
      callTools([
        { callId: 'c1', name: 'gh__comment', input: { q: 'a' } },
        { callId: 'c2', name: 'gh__add_labels', input: { q: 'b' } },
      ]),
      answer('done'),
    ]);
    await loop(model, [first, second]).instance.process(run.id);

    expect(second.spans[0]![0]).toBeGreaterThanOrEqual(first.spans[0]![1]);
  });

  it('stores a large result in full and gives the model a truncated copy', async () => {
    const run = await createRun();
    const big = fakeTool('graph.find_owners', 'read', {
      result: () => ({ blob: 'x'.repeat(500) }),
    });
    const model = new ScriptedModel([
      callTools([{ callId: 'c1', name: 'graph__find_owners', input: { q: 'x' } }]),
      answer('ok'),
    ]);
    await loop(model, [big], { toolResultChars: 100 }).instance.process(run.id);

    const inContext = toolResults(await runs.listMessages(run.id))[0]!.output.value as {
      truncated: boolean;
      note: string;
      content: string;
    };
    expect(inContext.truncated).toBe(true);
    expect(inContext.content).toHaveLength(100);
    expect(inContext.note).toMatch(/100 of 511 characters/);
    expect((await runs.listToolCalls(run.id))[0]).toMatchObject({
      output: { blob: 'x'.repeat(500) },
      outputTruncated: true,
    });
  });

  // The cut is made on UTF-16 units. Halving a character outside the basic
  // plane leaves a lone surrogate, which Postgres refuses in jsonb, and the
  // same cut would be refused again on every retry of the run.
  it('never cuts a result in the middle of a character', async () => {
    const run = await createRun();
    const rocket = fakeTool('graph.find_owners', 'read', {
      // `{"blob":"` is 9 characters, so the pair sits at 29 and 30: a cut at 30 splits it.
      result: () => ({ blob: `${'x'.repeat(20)}\u{1F680}${'y'.repeat(100)}` }),
    });
    const model = new ScriptedModel([
      callTools([{ callId: 'c1', name: 'graph__find_owners', input: { q: 'x' } }]),
      answer('ok'),
    ]);
    expect(await loop(model, [rocket], { toolResultChars: 30 }).instance.process(run.id)).toBe(
      'finished',
    );

    const inContext = toolResults(await runs.listMessages(run.id))[0]!.output.value as {
      note: string;
      content: string;
    };
    expect(inContext.content).toBe(`{"blob":"${'x'.repeat(20)}`);
    expect(inContext.note).toMatch(/29 of \d+ characters/);
    expect((await reload(run.id)).status).toBe('succeeded');
  });

  describe('approvals', () => {
    const ASK_READS = definition({
      grants: { services: { graph: { read: 'ask', write: 'off', delete: 'off' } }, tools: {} },
    });
    const approve = { decision: 'approve', actor: 'admin@example.com' } as const;

    // A run whose first step calls graph.find_owners, granted `ask`, once per input.
    async function asking(
      inputs: string[] = ['payments-api'],
      extra: Partial<AgentLoopOptions> = {},
    ) {
      const run = await createRun({ definition: ASK_READS });
      const owners = fakeTool('graph.find_owners', 'read');
      const model = new ScriptedModel([
        callTools(
          inputs.map((q, i) => ({ callId: `c${i + 1}`, name: 'graph__find_owners', input: { q } })),
        ),
        answer('done'),
      ]);
      const { instance, events } = loop(model, [owners], extra);
      return { run, owners, model, instance, events };
    }

    /** The run's approvals, keyed by the call each one is for. */
    async function approvalsByCall(runId: string) {
      const calls = new Map((await runs.listToolCalls(runId)).map((c) => [c.id, c.callId]));
      return new Map((await approvals.forRun(runId)).map((a) => [calls.get(a.toolCallId)!, a]));
    }

    it('offers a tool granted ask, and waits for a person before running it', async () => {
      const { run, owners, model, instance, events } = await asking();
      expect(await instance.process(run.id)).toBe('waiting');

      expect(model.requests[0]!.tools.map((t) => t.name)).toEqual(['graph__find_owners']);
      expect(owners.calls).toEqual([]);
      expect(await reload(run.id)).toMatchObject({ status: 'waiting_approval', warnings: [] });
      // No result yet: the transcript ends with the model's call.
      expect((await runs.listMessages(run.id)).map((m) => m.role)).toEqual(['user', 'assistant']);
      const [call] = await runs.listToolCalls(run.id);
      const hash = hashToolInput({ q: 'payments-api' });
      expect(call).toMatchObject({
        callId: 'c1',
        policy: 'ask',
        decision: 'ask',
        status: 'pending',
        inputHash: hash,
      });
      const [approval] = await approvals.forRun(run.id);
      expect(approval).toMatchObject({
        toolCallId: call!.id,
        status: 'pending',
        summary: 'graph.find_owners {"q":"payments-api"}',
        inputHash: hash,
      });
      expect(call!.approvalId).toBe(approval!.id);
      expect(Date.parse(approval!.expiresAt) - Date.parse(approval!.requestedAt)).toBe(
        24 * 3600 * 1000,
      );
      expect(events.at(-1)).toEqual({ runId: run.id, status: 'waiting_approval' });
    });

    it('asks before a write when the run says always ask', async () => {
      const run = await createRun({ writePolicy: 'always_ask' });
      const comment = fakeTool('gh.comment', 'write');
      const model = new ScriptedModel([
        callTools([{ callId: 'c1', name: 'gh__comment', input: { q: 'hi' } }]),
      ]);
      expect(await loop(model, [comment]).instance.process(run.id)).toBe('waiting');

      expect(comment.calls).toEqual([]);
      expect((await runs.listToolCalls(run.id))[0]).toMatchObject({
        policy: 'ask',
        decision: 'ask',
        status: 'pending',
      });
    });

    it('pauses a write granted allow when the run must ask first', async () => {
      // A webhook's run asks before any write; the tool's own grant says allow.
      const run = await createRun({
        writePolicy: 'always_ask',
        definition: definition({
          grants: { services: {}, tools: { 'graph.set_property': 'allow' } },
        }),
      });
      const sent: string[] = [];
      const tools = graphWriteTools({
        apiUrl: 'http://api:3001',
        tokens: RunTokens.fromBase64Key(randomBytes(32).toString('base64'))!,
        fetch: (async (url: string) => {
          sent.push(url);
          return new Response('{}', { status: 200 });
        }) as unknown as typeof fetch,
      });
      const model = new ScriptedModel([
        callTools([
          {
            callId: 'c1',
            name: 'graph__set_property',
            input: { entityId: 'a', propertyKey: 'tier', value: 'gold' },
          },
        ]),
      ]);
      expect(await loop(model, tools).instance.process(run.id)).toBe('waiting');

      expect(sent).toEqual([]);
      expect((await runs.listToolCalls(run.id))[0]).toMatchObject({
        toolId: 'graph.set_property',
        policy: 'ask',
        status: 'pending',
      });
      expect(await approvals.forRun(run.id)).toHaveLength(1);
    });

    it('does not offer graph write tools to an agent whose graph write grant is off', async () => {
      const run = await createRun({
        definition: definition({
          grants: {
            services: { graph: { read: 'allow', write: 'off', delete: 'off' } },
            tools: {},
          },
        }),
      });
      const tools = graphWriteTools({
        apiUrl: 'http://api:3001',
        tokens: RunTokens.fromBase64Key(randomBytes(32).toString('base64'))!,
      });
      const model = new ScriptedModel([answer('ok')]);
      await loop(model, [fakeTool('graph.find_owners', 'read'), ...tools]).instance.process(run.id);
      expect(model.requests[0]!.tools.map((t) => t.name)).toEqual(['graph__find_owners']);
    });

    it('cuts a long summary to 300 characters', async () => {
      const { run, instance } = await asking(['x'.repeat(400)], { approvalTtlHours: 2 });
      await instance.process(run.id);

      const [approval] = await approvals.forRun(run.id);
      expect(approval!.summary).toHaveLength(300);
      expect(approval!.summary).toBe(`graph.find_owners {"q":"${'x'.repeat(275)}…`);
      expect(Date.parse(approval!.expiresAt) - Date.parse(approval!.requestedAt)).toBe(
        2 * 3600 * 1000,
      );
    });

    it('runs an approved call with the input that was approved', async () => {
      const { run, owners, model, instance } = await asking();
      await instance.process(run.id);
      const [approval] = await approvals.forRun(run.id);
      expect((await approvals.decide(approval!.id, approve)).resumed).toBe(true);

      expect(await instance.process(run.id)).toBe('finished');
      expect(owners.calls).toEqual([{ q: 'payments-api' }]);
      expect((await runs.listToolCalls(run.id))[0]).toMatchObject({
        decision: 'ask',
        status: 'succeeded',
        output: { answer: 'payments-api' },
        approvalId: approval!.id,
      });
      expect(toolResults(await runs.listMessages(run.id))).toEqual([
        expect.objectContaining({
          toolCallId: 'c1',
          output: { type: 'json', value: { answer: 'payments-api' } },
        }),
      ]);
      expect(model.requests).toHaveLength(2);
      expect((await reload(run.id)).status).toBe('succeeded');
    });

    it('tells the model a call was denied, with the reason', async () => {
      const { run, owners, instance } = await asking();
      await instance.process(run.id);
      const [approval] = await approvals.forRun(run.id);
      await approvals.decide(approval!.id, {
        decision: 'deny',
        actor: 'admin@example.com',
        reason: 'Not during the freeze.',
      });

      expect(await instance.process(run.id)).toBe('finished');
      expect(owners.calls).toEqual([]);
      expect(toolResults(await runs.listMessages(run.id))[0]!.output.value).toEqual({
        error: {
          code: 'APPROVAL_DENIED',
          message: 'A person denied this call. Reason: Not during the freeze.',
        },
      });
      expect((await reload(run.id)).status).toBe('succeeded');
    });

    it('tells the model a call expired', async () => {
      const { run, owners, instance } = await asking();
      await instance.process(run.id);
      await database.db.query(
        `UPDATE approvals SET expires_at = now() - interval '1 second' WHERE run_id = $1`,
        [run.id],
      );
      expect(await approvals.expireDue()).toEqual([run.id]);

      expect(await instance.process(run.id)).toBe('finished');
      expect(owners.calls).toEqual([]);
      expect(toolResults(await runs.listMessages(run.id))[0]!.output.value).toEqual({
        error: { code: 'APPROVAL_EXPIRED', message: 'No one decided on this call in time.' },
      });
      expect((await runs.listToolCalls(run.id))[0]).toMatchObject({ status: 'expired' });
      expect((await reload(run.id)).status).toBe('succeeded');
    });

    it('waits for every approval of a step before resuming', async () => {
      const { run, owners, instance } = await asking(['a', 'b']);
      expect(await instance.process(run.id)).toBe('waiting');
      const byCall = await approvalsByCall(run.id);
      expect([...byCall.keys()].sort()).toEqual(['c1', 'c2']);

      expect((await approvals.decide(byCall.get('c1')!.id, approve)).resumed).toBe(false);
      expect((await reload(run.id)).status).toBe('waiting_approval');
      const denied = await approvals.decide(byCall.get('c2')!.id, {
        decision: 'deny',
        actor: 'admin@example.com',
      });
      expect(denied.resumed).toBe(true);

      expect(await instance.process(run.id)).toBe('finished');
      expect(owners.calls).toEqual([{ q: 'a' }]);
      const messages = await runs.listMessages(run.id);
      expect(messages.filter((m) => m.role === 'tool')).toHaveLength(1);
      expect(toolResults(messages).map((r) => [r.toolCallId, r.output.value])).toEqual([
        ['c1', { answer: 'a' }],
        ['c2', { error: { code: 'APPROVAL_DENIED', message: 'A person denied this call.' } }],
      ]);
    });

    // Writes run in call order: one the model may make alone does not go
    // ahead of an earlier one that waits for a person.
    it('runs no call of a step while one of them waits for a person', async () => {
      const run = await createRun({
        definition: definition({
          grants: {
            services: { gh: { read: 'allow', write: 'allow', delete: 'off' } },
            tools: { 'gh.comment': 'ask' },
          },
        }),
      });
      const comment = fakeTool('gh.comment', 'write');
      const labels = fakeTool('gh.add_labels', 'write');
      const model = new ScriptedModel([
        callTools([
          { callId: 'c1', name: 'gh__comment', input: { q: 'first' } },
          { callId: 'c2', name: 'gh__add_labels', input: { q: 'second' } },
        ]),
        answer('done'),
      ]);
      const { instance } = loop(model, [comment, labels]);
      expect(await instance.process(run.id)).toBe('waiting');
      expect(labels.calls).toEqual([]);
      expect((await runs.listToolCalls(run.id)).map((c) => [c.callId, c.decision])).toEqual([
        ['c1', 'ask'],
      ]);

      const [approval] = await approvals.forRun(run.id);
      await approvals.decide(approval!.id, approve);
      expect(await instance.process(run.id)).toBe('finished');
      expect(comment.spans[0]![1]).toBeLessThanOrEqual(labels.spans[0]![0]);
      expect((await runs.listToolCalls(run.id)).map((c) => [c.callId, c.decision])).toEqual([
        ['c1', 'ask'],
        ['c2', 'allow'],
      ]);
    });

    it('runs no call whose input differs from the one approved', async () => {
      const { run, owners, instance } = await asking();
      await instance.process(run.id);
      const [approval] = await approvals.forRun(run.id);
      await database.db.query('UPDATE approvals SET input_hash = $2 WHERE id = $1', [
        approval!.id,
        hashToolInput({ q: 'another-service' }),
      ]);
      await approvals.decide(approval!.id, approve);

      expect(await instance.process(run.id)).toBe('finished');
      expect(owners.calls).toEqual([]);
      const error = {
        code: 'APPROVAL_MISMATCH',
        message: 'The input differs from the one a person approved.',
      };
      expect((await runs.listToolCalls(run.id))[0]).toMatchObject({ status: 'failed', error });
      expect(toolResults(await runs.listMessages(run.id))[0]!.output.value).toEqual({ error });
    });

    it('does not run an approved write twice after a crash', async () => {
      const run = await createRun({ writePolicy: 'always_ask' });
      const comment = fakeTool('gh.comment', 'write');
      const model = new ScriptedModel([
        callTools([{ callId: 'c1', name: 'gh__comment', input: { q: 'hi' } }]),
        answer('I will check before retrying.'),
      ]);
      const { instance } = loop(model, [comment]);
      await instance.process(run.id);
      const [approval] = await approvals.forRun(run.id);
      await approvals.decide(approval!.id, approve);
      // A worker took the resumed run and died while the approved write ran.
      await runs.claim(run.id, 'worker-dead', 60);
      const [pending] = await runs.listToolCalls(run.id);
      await runs.startToolCall(
        {
          runId: run.id,
          callId: 'c1',
          messageSeq: pending!.messageSeq,
          toolId: 'gh.comment',
          service: 'gh',
          effect: 'write',
          policy: 'ask',
          decision: 'ask',
          status: 'executing',
          input: { q: 'hi' },
        },
        'worker-dead',
      );
      await database.db.query(
        `UPDATE runs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`,
        [run.id],
      );

      expect(await instance.process(run.id)).toBe('finished');
      expect(comment.calls).toEqual([]);
      expect((await runs.listToolCalls(run.id))[0]).toMatchObject({ status: 'outcome_unknown' });
      expect(toolResults(await runs.listMessages(run.id))[0]!.output.value).toEqual({
        error: { code: 'OUTCOME_UNKNOWN', message: expect.stringMatching(/check/i) },
      });
    });

    describe('time limit', () => {
      const MINUTE_LIMIT = definition({
        limits: { maxSteps: 10, maxTokens: 100_000, timeoutSeconds: 60, dailyTokens: 1_000_000 },
        grants: ASK_READS.grants,
      });

      // Asks on the run's first step, then has a person approve `minutesLater`
      // minutes on: the runner's clock and the decision both move on that far.
      async function approvedLater(minutesLater: number) {
        const run = await createRun({ definition: MINUTE_LIMIT });
        const owners = fakeTool('graph.find_owners', 'read');
        const model = new ScriptedModel([
          callTools([{ callId: 'c1', name: 'graph__find_owners', input: { q: 'payments-api' } }]),
          answer('team-payments'),
        ]);
        expect(await loop(model, [owners]).instance.process(run.id)).toBe('waiting');
        const [approval] = await approvals.forRun(run.id);
        await approvals.decide(approval!.id, approve);
        await database.db.query(
          `UPDATE approvals SET decided_at = decided_at + make_interval(mins => $2) WHERE id = $1`,
          [approval!.id, minutesLater],
        );
        return { run, owners, model };
      }

      it('does not count the wait for a person against the time limit', async () => {
        const { run, owners, model } = await approvedLater(2);
        // Two minutes after the run started: twice its limit, all of it waiting.
        const later = () => new Date(Date.now() + 120_000);
        expect(await loop(model, [owners], { now: later }).instance.process(run.id)).toBe(
          'finished',
        );

        expect(owners.calls).toEqual([{ q: 'payments-api' }]);
        expect(model.requests).toHaveLength(2);
        expect(model.requests[1]!.messages.at(-1)).toMatchObject({
          role: 'tool',
          content: [expect.objectContaining({ toolCallId: 'c1' })],
        });
        expect(await reload(run.id)).toMatchObject({
          status: 'succeeded',
          output: { text: 'team-payments' },
        });
      });

      // The clock restarts at the decision, not at each resume: a run that is
      // picked up again later still has only what was left.
      it('counts the time after the decision', async () => {
        const { run, owners, model } = await approvedLater(2);
        // Two minutes after the decision: twice the limit.
        const later = () => new Date(Date.now() + 240_000);
        expect(await loop(model, [owners], { now: later }).instance.process(run.id)).toBe(
          'finished',
        );

        expect(model.requests).toHaveLength(1);
        expect(await reload(run.id)).toMatchObject({
          status: 'failed',
          error: { code: 'TIMEOUT' },
        });
      });
    });

    it('cancels instead of parking when a cancel arrived meanwhile', async () => {
      const run = await createRun({ definition: ASK_READS });
      const owners = fakeTool('graph.find_owners', 'read');
      const model = new ScriptedModel([
        async (request) => {
          await runs.requestCancel(run.id);
          return callTools([{ callId: 'c1', name: 'graph__find_owners', input: { q: 'x' } }])(
            request,
          );
        },
      ]);
      const finished: RunRecord[] = [];
      // No heartbeat during the test: only parking sees the cancel.
      const { instance, events } = loop(model, [owners], {
        renewEveryMs: 60_000,
        onRunFinished: (done) => finished.push(done),
      });
      expect(await instance.process(run.id)).toBe('finished');

      expect(owners.calls).toEqual([]);
      expect(await reload(run.id)).toMatchObject({ status: 'cancelled', cancelRequested: true });
      expect((await approvals.forRun(run.id))[0]).toMatchObject({ status: 'expired' });
      expect((await runs.listToolCalls(run.id))[0]).toMatchObject({ status: 'expired' });
      expect(events.at(-1)).toEqual({ runId: run.id, status: 'cancelled' });
      expect(finished.map((r) => r.status)).toEqual(['cancelled']);
    });

    // A person decided before the run could park. Nothing would resume a
    // parked run then, so the same process carries on.
    it('carries on at once when every approval was decided before the run parked', async () => {
      const quick: AgentLoopOptions['approvals'] = {
        open: async (...args) => {
          const opened = await approvals.open(...args);
          await approvals.decide(opened.approval.id, approve);
          return opened;
        },
        forRun: (runId) => approvals.forRun(runId),
      };
      const { run, owners, instance, events } = await asking(['payments-api'], {
        approvals: quick,
      });

      expect(await instance.process(run.id)).toBe('finished');
      expect(owners.calls).toEqual([{ q: 'payments-api' }]);
      expect((await reload(run.id)).status).toBe('succeeded');
      expect(events).not.toContainEqual({ runId: run.id, status: 'waiting_approval' });
    });

    // A worker asked for c1 (graph.find_owners, granted ask) and died before
    // it parked the run; its lease has run out, so another worker takes it.
    async function diedBeforeParking() {
      const run = await createRun({ definition: ASK_READS });
      await runs.claim(run.id, 'worker-dead', 60);
      const input = { q: 'payments-api' };
      const [assistant] = await runs.appendMessages(run.id, [
        toolCallMessage([{ callId: 'c1', name: 'graph__find_owners', input }]),
      ]);
      await runs.recordStep(run.id, { input: 100, output: 10 });
      await approvals.open(
        {
          runId: run.id,
          callId: 'c1',
          messageSeq: assistant!.seq,
          toolId: 'graph.find_owners',
          service: 'graph',
          effect: 'read',
          policy: 'ask',
          decision: 'ask',
          status: 'pending',
          input,
          inputHash: hashToolInput(input),
        },
        { summary: 'graph.find_owners {"q":"payments-api"}', ttlHours: 24 },
        'worker-dead',
      );
      await database.db.query(
        `UPDATE runs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`,
        [run.id],
      );
      return run;
    }

    // The next worker must not ask again: the call already has its approval.
    it('parks again without asking twice when a worker died before parking', async () => {
      const run = await diedBeforeParking();
      const owners = fakeTool('graph.find_owners', 'read');
      const { instance } = loop(new ScriptedModel([]), [owners]);

      expect(await instance.process(run.id)).toBe('waiting');
      expect(owners.calls).toEqual([]);
      expect(await approvals.forRun(run.id)).toHaveLength(1);
      expect((await reload(run.id)).status).toBe('waiting_approval');
    });

    // The runner came back without the tool. The approval still decides:
    // finished early, the call would leave it pending, listed to people and
    // holding up the run's next park until it expired.
    it('waits for a pending approval even when its tool is no longer offered, and fails the call once approved', async () => {
      const run = await diedBeforeParking();
      const model = new ScriptedModel([answer('That tool is gone.')]);
      const { instance } = loop(model, []);

      expect(await instance.process(run.id)).toBe('waiting');
      expect((await reload(run.id)).status).toBe('waiting_approval');
      expect((await runs.listToolCalls(run.id))[0]).toMatchObject({ status: 'pending' });
      const [approval] = await approvals.forRun(run.id);
      expect(approval).toMatchObject({ status: 'pending' });

      await approvals.decide(approval!.id, approve);
      expect(await instance.process(run.id)).toBe('finished');
      const error = {
        code: 'UNKNOWN_TOOL',
        message: 'There is no tool named graph__find_owners. Use only the tools you were given.',
      };
      expect(await runs.listToolCalls(run.id)).toEqual([
        expect.objectContaining({ callId: 'c1', status: 'failed', error }),
      ]);
      expect((await approvals.forRun(run.id)).map((a) => a.status)).toEqual(['approved']);
      expect(toolResults(await runs.listMessages(run.id))[0]!.output.value).toEqual({ error });
      expect((await reload(run.id)).status).toBe('succeeded');
    });

    it('fails an approved call whose input no longer parses, without running it', async () => {
      const { run, owners, instance } = await asking();
      await instance.process(run.id);
      const [approval] = await approvals.forRun(run.id);
      await approvals.decide(approval!.id, approve);
      // The runner came back with a stricter version of the tool.
      const stricter: FakeTool = {
        ...owners,
        parse: () => ({ ok: false, message: 'q: must name a service' }),
      };

      expect(
        await loop(new ScriptedModel([answer('ok')]), [stricter]).instance.process(run.id),
      ).toBe('finished');
      expect(owners.calls).toEqual([]);
      const error = { code: 'INVALID_INPUT', message: 'q: must name a service' };
      expect(await runs.listToolCalls(run.id)).toEqual([
        expect.objectContaining({ status: 'failed', error, approvalId: approval!.id }),
      ]);
      expect(toolResults(await runs.listMessages(run.id))[0]!.output.value).toEqual({ error });
    });

    it('fails a call granted ask whose input is invalid, without asking', async () => {
      const run = await createRun({ definition: ASK_READS });
      const owners = fakeTool('graph.find_owners', 'read');
      const model = new ScriptedModel([
        callTools([{ callId: 'c1', name: 'graph__find_owners', input: { q: 42 } }]),
        answer('Sorry.'),
      ]);
      expect(await loop(model, [owners]).instance.process(run.id)).toBe('finished');

      expect(owners.calls).toEqual([]);
      expect(await approvals.forRun(run.id)).toEqual([]);
      const error = { code: 'INVALID_INPUT', message: 'q: expected a string' };
      expect(await runs.listToolCalls(run.id)).toEqual([
        expect.objectContaining({ decision: 'ask', status: 'failed', error, approvalId: null }),
      ]);
      expect(toolResults(await runs.listMessages(run.id))[0]!.output.value).toEqual({ error });
    });
  });

  describe('limits', () => {
    it('fails with STEP_LIMIT when the model keeps calling tools past maxSteps', async () => {
      const run = await createRun({
        definition: definition({
          limits: { maxSteps: 2, maxTokens: 100_000, timeoutSeconds: 300, dailyTokens: 1_000_000 },
        }),
      });
      const model = new ScriptedModel([
        callTools([{ callId: 'c1', name: 'graph__find_owners', input: { q: 'a' } }]),
        callTools([{ callId: 'c2', name: 'graph__find_owners', input: { q: 'b' } }]),
        answer('never reached'),
      ]);
      await loop(model, [fakeTool('graph.find_owners', 'read')]).instance.process(run.id);

      expect(model.requests).toHaveLength(2);
      expect(await reload(run.id)).toMatchObject({
        status: 'failed',
        error: { code: 'STEP_LIMIT' },
        steps: 2,
      });
      // A call made on the last step is kept in the transcript but never run.
      expect((await runs.listToolCalls(run.id)).map((c) => c.callId)).toEqual(['c1']);
      expect((await runs.listMessages(run.id)).at(-1)!.role).toBe('assistant');
    });

    it('asks for an answer on the last allowed step, from what the run found', async () => {
      const run = await createRun({
        definition: definition({
          limits: { maxSteps: 2, maxTokens: 100_000, timeoutSeconds: 300, dailyTokens: 1_000_000 },
        }),
      });
      const model = new ScriptedModel([
        callTools([{ callId: 'c1', name: 'graph__find_owners', input: { q: 'a' } }]),
        answer('team-a, as far as I found.'),
      ]);
      await loop(model, [fakeTool('graph.find_owners', 'read')]).instance.process(run.id);

      // Tools stay declared (Gemini invents tool names when they vanish from a
      // transcript that used them); the instructions ask for an answer.
      expect(model.requests[1]!.tools).toHaveLength(1);
      expect(model.requests[0]!.instructions).not.toMatch(/last step/i);
      expect(model.requests[1]!.instructions).toMatch(/last step.*answer now/i);
      // A note at the end of the transcript is what long transcripts heed
      // (measured live); it is stored, tagged so the UI can show it as a note.
      const note = model.requests[1]!.messages.at(-1)!;
      expect(note).toMatchObject({
        role: 'user',
        content: expect.stringMatching(/last step/i),
        providerOptions: { shipit: { kind: 'step-limit-note' } },
      });
      const stored = (await runs.listMessages(run.id)).map((m) => m.content);
      expect(stored.filter((m) => JSON.stringify(m).includes('step-limit-note'))).toHaveLength(1);
      expect(await reload(run.id)).toMatchObject({
        status: 'succeeded',
        output: { text: 'team-a, as far as I found.' },
      });
    });

    it('fails with BUDGET_EXCEEDED once the run has used its tokens', async () => {
      const run = await createRun({
        definition: definition({
          limits: { maxSteps: 10, maxTokens: 1_000, timeoutSeconds: 300, dailyTokens: 1_000_000 },
        }),
      });
      const model = new ScriptedModel([
        callTools([{ callId: 'c1', name: 'graph__find_owners', input: { q: 'a' } }], {
          input: 900,
          output: 200,
        }),
        answer('never reached'),
      ]);
      await loop(model, [fakeTool('graph.find_owners', 'read')]).instance.process(run.id);

      expect(model.requests).toHaveLength(1);
      expect((await reload(run.id)).error).toMatchObject({ code: 'BUDGET_EXCEEDED' });
    });

    it('applies the instance ceiling when it is lower than the agent’s own limit', async () => {
      const run = await createRun();
      const model = new ScriptedModel([
        callTools([{ callId: 'c1', name: 'graph__find_owners', input: { q: 'a' } }]),
        answer('never reached'),
      ]);
      await loop(model, [fakeTool('graph.find_owners', 'read')], {
        ceilings: { ...CEILINGS, maxSteps: 1 },
      }).instance.process(run.id);

      expect((await reload(run.id)).error).toMatchObject({ code: 'STEP_LIMIT' });
    });

    it('refuses to start with DAILY_LIMIT when the agent spent its daily tokens', async () => {
      const earlier = await createRun();
      await runs.recordStep(earlier.id, { input: 999_000, output: 1_000 });
      const run = await createRun();
      const model = new ScriptedModel([answer('never reached')]);
      await loop(model, []).instance.process(run.id);

      expect(model.requests).toHaveLength(0);
      expect((await reload(run.id)).error).toMatchObject({ code: 'DAILY_LIMIT' });
    });

    it('fails with TIMEOUT once the run is older than its timeout', async () => {
      const run = await createRun();
      // A minute past the 300-second timeout.
      const later = () => new Date(Date.now() + 360_000);
      const model = new ScriptedModel([answer('never reached')]);
      await loop(model, [], { now: later }).instance.process(run.id);

      expect(model.requests).toHaveLength(0);
      expect((await reload(run.id)).error).toMatchObject({ code: 'TIMEOUT' });
    });
  });

  describe('model outcomes', () => {
    it('fails with MODEL_REFUSED when the model stops for safety', async () => {
      const run = await createRun();
      const model = new ScriptedModel([
        () => ({
          messages: [],
          toolCalls: [],
          text: '',
          finish: 'refusal',
          usage: { input: 5, output: 0 },
        }),
      ]);
      await loop(model, []).instance.process(run.id);
      expect((await reload(run.id)).error).toMatchObject({ code: 'MODEL_REFUSED' });
    });

    it('fails with the model layer’s code when the call fails', async () => {
      for (const code of ['MODEL_ERROR', 'CONTEXT_EXCEEDED'] as const) {
        const run = await createRun();
        const model = new ScriptedModel([
          () => {
            throw new ModelCallError(code, `boom ${code}`);
          },
        ]);
        await loop(model, []).instance.process(run.id);
        expect((await reload(run.id)).error).toEqual({ code, message: `boom ${code}` });
      }
    });

    it('fails with MODEL_ERROR when the agent names a model the instance does not offer', async () => {
      const run = await createRun({ definition: definition({ model: 'retired-model' }) });
      const model = new ScriptedModel([answer('never reached')]);
      await loop(model, []).instance.process(run.id);
      expect(model.requests).toHaveLength(0);
      expect((await reload(run.id)).error).toMatchObject({
        code: 'MODEL_ERROR',
        message: expect.stringContaining('retired-model'),
      });
    });

    it('offers no tools to a model that cannot call them, and says so', async () => {
      // Neither the tools it may use alone nor those that ask first.
      const run = await createRun({
        definition: definition({
          grants: {
            services: { graph: { read: 'allow', write: 'off', delete: 'off' } },
            tools: { 'gh.comment': 'ask' },
          },
        }),
      });
      const model = new ScriptedModel([answer('ok')]);
      await loop(model, [fakeTool('graph.find_owners', 'read'), fakeTool('gh.comment', 'write')], {
        models: [{ ...MODEL, tools: false }],
      }).instance.process(run.id);
      expect(model.requests[0]!.tools).toEqual([]);
      expect((await reload(run.id)).warnings).toContain(
        'Model gemini cannot call tools, so none were offered.',
      );
    });
  });

  describe('cancel', () => {
    it('aborts the model call in flight and ends the run cancelled', async () => {
      const run = await createRun();
      const model = new ScriptedModel([
        (request) =>
          new Promise((_resolve, reject) => {
            void runs.requestCancel(run.id);
            request.signal.addEventListener('abort', () =>
              reject(new ModelCallError('ABORTED', 'aborted')),
            );
          }),
      ]);
      expect(await loop(model, []).instance.process(run.id)).toBe('finished');
      expect((await reload(run.id)).status).toBe('cancelled');
    });

    // The heartbeat is the only thing that tells a worker in a model call
    // about a cancel. A turn whose last step returns before the next beat goes
    // straight to parking the run, which must settle the request instead of
    // dropping it.
    it('ends a chat cancelled when the request lands as the last step of a turn returns', async () => {
      const run = await createRun({ mode: 'chat', text: 'Hi' });
      const model = new ScriptedModel([
        async (request) => {
          await runs.requestCancel(run.id);
          return answer('Hello.')(request);
        },
      ]);
      const { instance, events } = loop(model, [], { renewEveryMs: 60_000 });
      expect(await instance.process(run.id)).toBe('finished');
      expect(await reload(run.id)).toMatchObject({ status: 'cancelled', cancelRequested: true });
      expect(events.at(-1)).toEqual({ runId: run.id, status: 'cancelled' });
    });

    it('does nothing for a run that was cancelled before a worker took it', async () => {
      const run = await createRun();
      await runs.requestCancel(run.id);
      const model = new ScriptedModel([answer('never reached')]);
      expect(await loop(model, []).instance.process(run.id)).toBe('not_claimed');
      expect(model.requests).toHaveLength(0);
    });
  });

  describe('chat', () => {
    it('ends each turn waiting for input and continues on the next message', async () => {
      const run = await createRun({ mode: 'chat', text: 'Hi' });
      const model = new ScriptedModel([answer('Hello. Ask me about owners.'), answer('team-a')]);
      const { instance } = loop(model, []);
      expect(await instance.process(run.id)).toBe('waiting');
      expect((await reload(run.id)).status).toBe('waiting_input');

      await runs.addUserMessage(run.id, userMessage('Who owns x?'));
      expect(await instance.process(run.id)).toBe('waiting');
      expect(model.requests[1]!.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
      expect((await reload(run.id)).steps).toBe(2);
    });

    it('applies the step and token limits to each turn, not to the whole conversation', async () => {
      const run = await createRun({
        mode: 'chat',
        definition: definition({
          limits: { maxSteps: 2, maxTokens: 300, timeoutSeconds: 300, dailyTokens: 1_000_000 },
        }),
      });
      const owners = fakeTool('graph.find_owners', 'read');
      const model = new ScriptedModel([
        callTools([{ callId: 'c1', name: 'graph__find_owners', input: { q: 'a' } }]),
        answer('team-a'),
        callTools([{ callId: 'c2', name: 'graph__find_owners', input: { q: 'b' } }]),
        answer('team-b'),
      ]);
      const { instance } = loop(model, [owners]);
      expect(await instance.process(run.id)).toBe('waiting');
      await runs.addUserMessage(run.id, userMessage('And b?'));
      // Two steps and 220 tokens already spent; the second turn gets its own two and 300.
      expect(await instance.process(run.id)).toBe('waiting');
      expect(await reload(run.id)).toMatchObject({ status: 'waiting_input', steps: 4 });
      expect(owners.calls).toEqual([{ q: 'a' }, { q: 'b' }]);
    });

    // The last-step note says "you cannot call tools any more". It belongs to
    // the question that ran out of steps; replayed on the next question it
    // would talk the model out of using its tools for the rest of the chat.
    it('does not replay an earlier question’s last-step note on the next question', async () => {
      const run = await createRun({
        mode: 'chat',
        definition: definition({
          limits: { maxSteps: 2, maxTokens: 100_000, timeoutSeconds: 300, dailyTokens: 1_000_000 },
        }),
      });
      const model = new ScriptedModel([
        callTools([{ callId: 'c1', name: 'graph__find_owners', input: { q: 'a' } }]),
        answer('team-a, as far as I found.'),
        answer('Yes.'),
      ]);
      const { instance } = loop(model, [fakeTool('graph.find_owners', 'read')]);
      expect(await instance.process(run.id)).toBe('waiting');
      await runs.addUserMessage(run.id, userMessage('Is team-a still around?'));
      expect(await instance.process(run.id)).toBe('waiting');

      const isNote = (m: unknown) => JSON.stringify(m).includes('step-limit-note');
      // The first question's last step saw the note …
      expect(model.requests[1]!.messages.some(isNote)).toBe(true);
      // … the second question does not, though the transcript keeps it.
      expect(model.requests[2]!.messages.some(isNote)).toBe(false);
      expect(model.requests[2]!.messages.at(-1)).toMatchObject({
        role: 'user',
        content: 'Is team-a still around?',
      });
      const stored = (await runs.listMessages(run.id)).map((m) => m.content);
      expect(stored.filter(isNote)).toHaveLength(1);
    });
  });

  describe('crash recovery', () => {
    // A worker died after the model asked for tools and after it wrote the
    // tool_calls row as executing, before the result was appended. The run's
    // lease has run out, so another worker takes it.
    async function crashedMidTool(effect: 'read' | 'write') {
      const name = effect === 'read' ? 'graph__find_owners' : 'gh__comment';
      const toolId = effect === 'read' ? 'graph.find_owners' : 'gh.comment';
      const run = await createRun();
      await runs.claim(run.id, 'worker-dead', 60);
      const [assistant] = await runs.appendMessages(run.id, [
        toolCallMessage([{ callId: 'c1', name, input: { q: 'x' } }]),
      ]);
      await runs.recordStep(run.id, { input: 100, output: 10 });
      await runs.startToolCall({
        runId: run.id,
        callId: 'c1',
        messageSeq: assistant!.seq,
        toolId,
        service: toolId.split('.')[0]!,
        effect,
        policy: 'allow',
        decision: 'allow',
        status: 'executing',
        input: { q: 'x' },
      });
      await database.db.query(
        `UPDATE runs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`,
        [run.id],
      );
      return run;
    }

    it('re-runs a read that was in flight', async () => {
      const run = await crashedMidTool('read');
      const owners = fakeTool('graph.find_owners', 'read');
      const model = new ScriptedModel([answer('team-a')]);
      expect(await loop(model, [owners]).instance.process(run.id)).toBe('finished');

      expect(owners.calls).toEqual([{ q: 'x' }]);
      expect((await runs.listToolCalls(run.id))[0]).toMatchObject({ status: 'succeeded' });
      expect((await reload(run.id)).status).toBe('succeeded');
    });

    it('never repeats a write that was in flight; the model is told its outcome is unknown', async () => {
      const run = await crashedMidTool('write');
      const comment = fakeTool('gh.comment', 'write');
      const model = new ScriptedModel([answer('I will check before retrying.')]);
      await loop(model, [comment]).instance.process(run.id);

      expect(comment.calls).toEqual([]);
      expect((await runs.listToolCalls(run.id))[0]).toMatchObject({ status: 'outcome_unknown' });
      expect(toolResults(await runs.listMessages(run.id))[0]!.output.value).toEqual({
        error: { code: 'OUTCOME_UNKNOWN', message: expect.stringMatching(/check/i) },
      });
    });

    // The runner can come back without a tool (its prerequisites are missing):
    // a write it left in flight is still reported, not treated as a lost run.
    it('reports an unknown outcome for a write in flight when the runner comes back without its tool', async () => {
      const run = await crashedMidTool('write');
      const model = new ScriptedModel([answer('I will check before retrying.')]);
      expect(await loop(model, []).instance.process(run.id)).toBe('finished');

      const error = { code: 'OUTCOME_UNKNOWN', message: expect.stringMatching(/check/i) };
      expect(await runs.listToolCalls(run.id)).toEqual([
        expect.objectContaining({ callId: 'c1', status: 'outcome_unknown', error }),
      ]);
      expect(toolResults(await runs.listMessages(run.id))[0]!.output.value).toEqual({ error });
      expect(model.requests).toHaveLength(1);
      expect((await reload(run.id)).status).toBe('succeeded');
    });

    it('reuses a result that was recorded before the crash instead of running the tool again', async () => {
      const run = await crashedMidTool('read');
      const [row] = await runs.listToolCalls(run.id);
      await runs.finishToolCall(row!.id, { status: 'succeeded', output: { answer: 'cached' } });
      const owners = fakeTool('graph.find_owners', 'read');
      const model = new ScriptedModel([answer('ok')]);
      await loop(model, [owners]).instance.process(run.id);

      expect(owners.calls).toEqual([]);
      expect(toolResults(await runs.listMessages(run.id))[0]!.output.value).toEqual({
        answer: 'cached',
      });
    });
  });

  it('stops without touching the run when another worker takes it over', async () => {
    const run = await createRun();
    const model = new ScriptedModel([
      async (request) => {
        // Another worker steals the run while the model call is in flight.
        await database.db.query(`UPDATE runs SET lease_owner = 'worker-other' WHERE id = $1`, [
          run.id,
        ]);
        return new Promise((_resolve, reject) =>
          request.signal.addEventListener('abort', () =>
            reject(new ModelCallError('ABORTED', 'aborted')),
          ),
        );
      },
    ]);
    expect(await loop(model, []).instance.process(run.id)).toBe('lease_lost');
    expect((await reload(run.id)).status).toBe('running');
  });

  // "A write is never repeated" has to hold against a worker that is alive
  // but has lost the run (cut off from Postgres for longer than its lease),
  // not only against one that died. The new holder settles the step's calls.
  it('does not start a write for a run it no longer holds', async () => {
    const run = await createRun();
    const comment = fakeTool('gh.comment', 'write', {
      result: async (input) => {
        // Another worker takes the run while the first write is in flight.
        if (input.q === 'first') {
          await database.db.query(`UPDATE runs SET lease_owner = 'worker-other' WHERE id = $1`, [
            run.id,
          ]);
        }
        return { ok: true };
      },
    });
    const model = new ScriptedModel([
      callTools([
        { callId: 'w1', name: 'gh__comment', input: { q: 'first' } },
        { callId: 'w2', name: 'gh__comment', input: { q: 'second' } },
      ]),
    ]);
    // No heartbeat during the test: the worker has not noticed.
    const { instance } = loop(model, [comment], { renewEveryMs: 60_000 });
    expect(await instance.process(run.id)).toBe('lease_lost');
    expect(comment.calls).toEqual([{ q: 'first' }]);
    expect((await runs.listToolCalls(run.id)).map((c) => c.callId)).toEqual(['w1']);
  });

  it('does not even try the next write once the heartbeat has seen the run taken over', async () => {
    const run = await createRun();
    const attempted: string[] = [];
    const counting = Object.create(runs) as RunStore;
    counting.startToolCall = (input, owner) => {
      attempted.push(input.callId);
      return runs.startToolCall(input, owner);
    };
    const comment = fakeTool('gh.comment', 'write', {
      result: async (input) => {
        if (input.q === 'first') {
          await database.db.query(`UPDATE runs SET lease_owner = 'worker-other' WHERE id = $1`, [
            run.id,
          ]);
          // Long enough for several heartbeats to see it.
          await new Promise((resolve) => setTimeout(resolve, 150));
        }
        return { ok: true };
      },
    });
    const model = new ScriptedModel([
      callTools([
        { callId: 'w1', name: 'gh__comment', input: { q: 'first' } },
        { callId: 'w2', name: 'gh__comment', input: { q: 'second' } },
      ]),
    ]);
    const { instance } = loop(model, [comment], { runs: counting, renewEveryMs: 20 });
    expect(await instance.process(run.id)).toBe('lease_lost');
    expect(attempted).toEqual(['w1']);
  });

  // A lease nobody could renew for its whole length has run out, whatever the
  // reason: the run may be another worker's by now.
  it('gives a run up when its lease could not be renewed for a whole lease', async () => {
    const run = await createRun();
    const model = new ScriptedModel([
      (request) =>
        new Promise((_resolve, reject) =>
          request.signal.addEventListener('abort', () =>
            reject(new ModelCallError('ABORTED', 'aborted')),
          ),
        ),
    ]);
    const unreachable = Object.create(runs) as RunStore;
    unreachable.renewLease = async () => {
      throw new Error('connection refused');
    };
    const { instance } = loop(model, [], {
      runs: unreachable,
      leaseSeconds: 0.1,
      renewEveryMs: 10,
      log: () => {},
    });
    expect(await instance.process(run.id)).toBe('lease_lost');
    expect((await reload(run.id)).status).toBe('running');
  });

  // One runner process works several runs at once. If its renewals fail for a
  // while (Postgres restarts) and the sweep re-queues the run, a second slot of
  // the same process claims it. The first slot must then be locked out, which
  // it is not if both slots hold the run under the same owner name.
  it('holds each claim under its own owner, so a slot that lost a run cannot write to it', async () => {
    const run = await createRun();
    const gates: Array<() => void> = [];
    const gated = (text: string) => async (request: Parameters<ReturnType<typeof answer>>[0]) => {
      await new Promise<void>((release) => gates.push(release));
      return answer(text)(request);
    };
    const model = new ScriptedModel([
      gated('from the slot that lost the run'),
      gated('from the slot that holds the run'),
    ]);
    // No renewals during the test: the first slot's lease stays expired.
    const { instance } = loop(model, [], { renewEveryMs: 60_000 });
    const until = async (ready: () => boolean) => {
      while (!ready()) await new Promise((r) => setTimeout(r, 5));
    };

    const first = instance.process(run.id);
    await until(() => gates.length === 1);
    await database.db.query(
      `UPDATE runs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`,
      [run.id],
    );
    const second = instance.process(run.id);
    await until(() => gates.length === 2);

    gates[0]!();
    expect(await first).toBe('lease_lost');
    gates[1]!();
    expect(await second).toBe('finished');
    const answers = (await runs.listMessages(run.id)).filter((m) => m.role === 'assistant');
    expect(answers.map((m) => m.content.content)).toEqual([
      [{ type: 'text', text: 'from the slot that holds the run' }],
    ]);
  });

  it('announces every append and the final status', async () => {
    const run = await createRun();
    const model = new ScriptedModel([
      callTools([{ callId: 'c1', name: 'graph__find_owners', input: { q: 'x' } }]),
      answer('ok'),
    ]);
    const { instance, events } = loop(model, [fakeTool('graph.find_owners', 'read')]);
    await instance.process(run.id);
    expect(events).toEqual([
      { runId: run.id, status: 'running' },
      { runId: run.id, seq: 1 },
      { runId: run.id, seq: 2 },
      { runId: run.id, seq: 3 },
      { runId: run.id, status: 'succeeded' },
    ]);
  });
});
