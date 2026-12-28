import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'vitest-axe';
import type { ToolCall } from '@/lib/agents-api';
import type { TranscriptItem, TranscriptToolCall } from '@/lib/transcript';
import { RunTranscript } from './run-transcript';

vi.mock('./approval-actions', () => ({
  ApprovalActions: ({ approvalId, onDecided }: { approvalId: string; onDecided: () => void }) => (
    <button onClick={onDecided}>decide {approvalId}</button>
  ),
}));

const record: ToolCall = {
  id: 'tc1',
  runId: 'r1',
  callId: 'c1',
  messageSeq: 1,
  toolId: 'graph.find_owners',
  service: 'graph',
  effect: 'read',
  policy: 'allow',
  decision: 'allow',
  status: 'succeeded',
  input: { id: 'shipit://service/checkout' },
  output: { owners: ['payments'] },
  outputTruncated: false,
  error: null,
  approvalId: null,
  approval: null,
  startedAt: '2026-10-04T00:00:01.000Z',
  finishedAt: '2026-10-04T00:00:01.250Z',
};

const waiting: TranscriptItem[] = [
  {
    kind: 'assistant',
    seq: 1,
    reasoning: [],
    toolCalls: [
      {
        callId: 'c2',
        toolId: 'github.create_issue',
        input: { title: 'x' },
        status: 'pending',
        record: { ...record, callId: 'c2', status: 'pending', approvalId: 'ap1' },
      },
    ],
    text: '',
  },
];

const items: TranscriptItem[] = [
  { kind: 'user', seq: 0, text: 'Who owns checkout?' },
  {
    kind: 'assistant',
    seq: 1,
    reasoning: ['Find the owners of checkout.'],
    toolCalls: [
      {
        callId: 'c1',
        toolId: 'graph.find_owners',
        input: record.input,
        status: 'succeeded',
        output: record.output,
        record,
        durationMs: 250,
      },
    ],
    text: 'The **payments** team owns it.',
  },
];

describe('RunTranscript', () => {
  it('shows the question, the tool call and the answer', () => {
    render(<RunTranscript items={items} />);
    expect(screen.getByText('Who owns checkout?')).toBeInTheDocument();
    expect(screen.getByText('graph.find_owners')).toBeInTheDocument();
    expect(screen.getByText(/done · 250 ms/)).toBeInTheDocument();
    expect(screen.getByText('payments').tagName).toBe('STRONG');
  });

  it('shows a call in progress as running', () => {
    const running: TranscriptItem[] = [
      items[0]!,
      {
        kind: 'assistant',
        seq: 1,
        reasoning: [],
        toolCalls: [{ callId: 'c1', toolId: 'graph.graph_stats', input: {}, status: 'executing' }],
        text: '',
      },
    ];
    render(<RunTranscript items={running} />);
    expect(screen.getByText('running')).toBeInTheDocument();
  });

  // The run view is the audit surface: each call says what it touched and why it ran.
  it('in full detail, shows each call’s service, effect, policy and decision', () => {
    render(<RunTranscript items={items} detail="full" />);
    expect(screen.getByText(/graph · read · policy allow · decision allow/)).toBeInTheDocument();
    expect(screen.getByText(/"owners"/)).toBeInTheDocument();
  });

  it('in full detail, says who decided each call that asked', async () => {
    const asked = (
      callId: string,
      status: TranscriptToolCall['status'],
      approval: ToolCall['approval'],
    ): TranscriptToolCall => ({
      callId,
      toolId: 'graph.set_property',
      input: {},
      status,
      record: {
        ...record,
        callId,
        status,
        policy: 'ask',
        decision: 'ask',
        approvalId: `ap-${callId}`,
        approval,
      },
    });
    const decidedAt = '2026-12-28T10:00:00.000Z';
    const { container } = render(
      <RunTranscript
        detail="full"
        items={[
          {
            kind: 'assistant',
            seq: 1,
            reasoning: [],
            toolCalls: [
              asked('c1', 'succeeded', {
                status: 'approved',
                decidedBy: 'alice@example.com',
                decidedAt,
                reason: null,
              }),
              asked('c2', 'denied', {
                status: 'denied',
                decidedBy: 'bob@example.com',
                decidedAt,
                reason: 'Not this service.',
              }),
              asked('c3', 'expired', {
                status: 'expired',
                decidedBy: null,
                decidedAt,
                reason: null,
              }),
            ],
            text: '',
          },
        ]}
      />,
    );
    expect(screen.getByText(/^Approved by alice@example\.com/)).toBeInTheDocument();
    expect(screen.getByText(/^Denied by bob@example\.com: Not this service\./)).toBeInTheDocument();
    expect(screen.getByText('Expired')).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it('says so when there is nothing yet', () => {
    render(<RunTranscript items={[]} emptyText="Ask the agent something to start." />);
    expect(screen.getByText('Ask the agent something to start.')).toBeInTheDocument();
  });

  it('offers Approve and Deny on a call waiting for a person who can decide', async () => {
    const onDecided = vi.fn();
    render(<RunTranscript items={waiting} canDecide onDecided={onDecided} />);
    await userEvent.click(screen.getByRole('button', { name: 'decide ap1' }));
    expect(onDecided).toHaveBeenCalled();
  });

  it('renders no body for a compact call with no input and nothing to decide', () => {
    const bare: TranscriptItem[] = [
      {
        kind: 'assistant',
        seq: 1,
        reasoning: [],
        toolCalls: [{ callId: 'c1', toolId: 'graph.graph_stats', input: {}, status: 'succeeded' }],
        text: '',
      },
    ];
    const { container } = render(<RunTranscript items={bare} />);
    // ToolCallCard wraps any body it is given in a <pre>, so no <pre> means no body was passed.
    expect(container.querySelector('pre')).toBeNull();
  });

  it('tells a person who cannot decide who can', () => {
    render(<RunTranscript items={waiting} />);
    expect(
      screen.getByText('Waiting for an admin or the agent’s author to approve.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /decide/ })).not.toBeInTheDocument();
  });

  it('has no axe violations', async () => {
    const { container } = render(<RunTranscript items={items} detail="full" />);
    expect(await axe(container)).toHaveNoViolations();
  });
});
