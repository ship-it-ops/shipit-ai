import { describe, it, expect } from 'vitest';
import type { RunMessage, ToolCall, TranscriptMessage } from './agents-api';
import { buildTranscript, mergeMessages, toolIdFromModelName } from './transcript';

let seq = 0;
function msg(content: TranscriptMessage): RunMessage {
  return {
    runId: 'r1',
    seq: seq++,
    role: content.role,
    content,
    createdAt: '2026-10-04T00:00:00Z',
  };
}

function record(callId: string, patch: Partial<ToolCall> = {}): ToolCall {
  return {
    id: `tc-${callId}`,
    runId: 'r1',
    callId,
    messageSeq: 1,
    toolId: 'graph.find_owners',
    service: 'graph',
    effect: 'read',
    policy: 'allow',
    decision: 'allow',
    status: 'succeeded',
    input: {},
    output: {},
    outputTruncated: false,
    error: null,
    approvalId: null,
    approval: null,
    startedAt: '2026-10-04T00:00:01.000Z',
    finishedAt: '2026-10-04T00:00:01.250Z',
    ...patch,
  };
}

describe('buildTranscript', () => {
  it('turns a question, a tool round and an answer into a user turn and an assistant turn', () => {
    seq = 0;
    const items = buildTranscript([
      msg({ role: 'user', content: 'Who owns checkout?' }),
      msg({
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'Look up the owners.' },
          {
            type: 'tool-call',
            toolCallId: 'c1',
            toolName: 'graph__find_owners',
            input: { id: 'x' },
          },
        ],
      }),
      msg({
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'c1',
            toolName: 'graph__find_owners',
            output: { type: 'json', value: { owners: ['payments'] } },
          },
        ],
      }),
      msg({ role: 'assistant', content: [{ type: 'text', text: 'The payments team owns it.' }] }),
    ]);

    expect(items).toHaveLength(2);
    expect(items[0]).toEqual({ kind: 'user', seq: 0, text: 'Who owns checkout?' });
    expect(items[1]).toMatchObject({
      kind: 'assistant',
      reasoning: ['Look up the owners.'],
      text: 'The payments team owns it.',
      toolCalls: [
        {
          callId: 'c1',
          toolId: 'graph.find_owners',
          input: { id: 'x' },
          status: 'succeeded',
          output: { owners: ['payments'] },
        },
      ],
    });
  });

  it('shows a call with no result yet as running', () => {
    seq = 0;
    const items = buildTranscript([
      msg({ role: 'user', content: 'q' }),
      msg({
        role: 'assistant',
        content: [
          { type: 'tool-call', toolCallId: 'c1', toolName: 'graph__graph_stats', input: {} },
        ],
      }),
    ]);
    expect(items[1]).toMatchObject({
      toolCalls: [{ toolId: 'graph.graph_stats', status: 'executing' }],
    });
  });

  it('marks a call whose result is an error as failed', () => {
    seq = 0;
    const items = buildTranscript([
      msg({ role: 'user', content: 'q' }),
      msg({
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'graph__nope', input: {} }],
      }),
      msg({
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'c1',
            toolName: 'graph__nope',
            output: { type: 'error-text', value: 'graph.nope is not available to this agent.' },
          },
        ],
      }),
    ]);
    expect(items[1]).toMatchObject({
      toolCalls: [{ status: 'failed', output: 'graph.nope is not available to this agent.' }],
    });
  });

  // The runner stores every result as JSON and reports a failed call (tool
  // error, invalid input, unknown tool, outcome unknown) as { error: { code,
  // message } } inside it (agent-runner/src/model/messages.ts). Chat has no
  // audit records, so this is all it has to tell failed from done.
  it('marks a call the runner answered with an error as failed', () => {
    seq = 0;
    const items = buildTranscript([
      msg({ role: 'user', content: 'q' }),
      msg({
        role: 'assistant',
        content: [
          { type: 'tool-call', toolCallId: 'c1', toolName: 'graph__find_owners', input: {} },
          { type: 'tool-call', toolCallId: 'c2', toolName: 'graph__graph_stats', input: {} },
        ],
      }),
      msg({
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'c1',
            toolName: 'graph__find_owners',
            output: {
              type: 'json',
              value: { error: { code: 'TOOL_ERROR', message: 'Neo4j unavailable' } },
            },
          },
          {
            type: 'tool-result',
            toolCallId: 'c2',
            toolName: 'graph__graph_stats',
            output: { type: 'json', value: { rows: [{ error: 'a column named error' }] } },
          },
        ],
      }),
    ]);
    expect(items[1]).toMatchObject({
      toolCalls: [
        { callId: 'c1', status: 'failed' },
        { callId: 'c2', status: 'succeeded' },
      ],
    });
  });

  // The audit record knows what the transcript cannot: denied versus failed,
  // the policy and decision, and how long the call took.
  it('prefers the audit record for a call when one is given', () => {
    seq = 0;
    const items = buildTranscript(
      [
        msg({ role: 'user', content: 'q' }),
        msg({
          role: 'assistant',
          content: [
            { type: 'tool-call', toolCallId: 'c1', toolName: 'graph__find_owners', input: {} },
          ],
        }),
      ],
      [record('c1', { status: 'denied', decision: 'deny' })],
    );
    expect(items[1]).toMatchObject({
      toolCalls: [{ status: 'denied', record: { decision: 'deny' }, durationMs: 250 }],
    });
  });

  it('keeps several tool rounds in one assistant turn, in order', () => {
    seq = 0;
    const call = (id: string, name: string) =>
      msg({
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: id, toolName: name, input: {} }],
      });
    const result = (id: string, name: string) =>
      msg({
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: id,
            toolName: name,
            output: { type: 'json', value: 1 },
          },
        ],
      });
    const items = buildTranscript([
      msg({ role: 'user', content: 'q' }),
      call('c1', 'graph__search_entities'),
      result('c1', 'graph__search_entities'),
      call('c2', 'graph__entity_detail'),
      result('c2', 'graph__entity_detail'),
      msg({ role: 'assistant', content: [{ type: 'text', text: 'Done.' }] }),
    ]);
    expect(items).toHaveLength(2);
    expect(items[1]).toMatchObject({
      text: 'Done.',
      toolCalls: [{ toolId: 'graph.search_entities' }, { toolId: 'graph.entity_detail' }],
    });
  });

  it('starts a new turn for each chat question', () => {
    seq = 0;
    const items = buildTranscript([
      msg({ role: 'user', content: 'first' }),
      msg({ role: 'assistant', content: [{ type: 'text', text: 'one' }] }),
      msg({ role: 'user', content: 'second' }),
      msg({ role: 'assistant', content: [{ type: 'text', text: 'two' }] }),
    ]);
    expect(items.map((i) => i.kind)).toEqual(['user', 'assistant', 'user', 'assistant']);
  });

  // The runner's last-step note is a message to the model, not something the
  // person asked; it never shows as a user turn.
  it('hides the runner’s step-limit note', () => {
    seq = 0;
    const items = buildTranscript([
      msg({ role: 'user', content: 'q' }),
      msg({
        role: 'user',
        content: 'You have reached the last step…',
        providerOptions: { shipit: { kind: 'step-limit-note' } },
      }),
      msg({ role: 'assistant', content: [{ type: 'text', text: 'answer' }] }),
    ]);
    expect(items.map((i) => i.kind)).toEqual(['user', 'assistant']);
  });
});

describe('mergeMessages', () => {
  it('adds new messages in sequence order and drops ones it already has', () => {
    seq = 0;
    const a = msg({ role: 'user', content: 'a' });
    const b = msg({ role: 'assistant', content: [{ type: 'text', text: 'b' }] });
    const c = msg({ role: 'user', content: 'c' });
    expect(mergeMessages([a, c], [b, c]).map((m) => m.seq)).toEqual([0, 1, 2]);
  });
});

describe('toolIdFromModelName', () => {
  it('turns the model-facing name back into the tool id', () => {
    expect(toolIdFromModelName('graph__find_owners')).toBe('graph.find_owners');
    expect(toolIdFromModelName('made_up')).toBe('made_up');
  });
});
