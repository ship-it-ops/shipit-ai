import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { axe } from 'vitest-axe';
import type { ToolCall } from '@/lib/agents-api';
import type { TranscriptItem } from '@/lib/transcript';
import { RunTranscript } from './run-transcript';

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
  startedAt: '2026-10-04T00:00:01.000Z',
  finishedAt: '2026-10-04T00:00:01.250Z',
};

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

  it('says so when there is nothing yet', () => {
    render(<RunTranscript items={[]} emptyText="Ask the agent something to start." />);
    expect(screen.getByText('Ask the agent something to start.')).toBeInTheDocument();
  });

  it('has no axe violations', async () => {
    const { container } = render(<RunTranscript items={items} detail="full" />);
    expect(await axe(container)).toHaveNoViolations();
  });
});
