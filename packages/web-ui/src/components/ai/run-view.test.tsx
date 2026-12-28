import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithQuery } from '@/test/render-with-query';
import {
  AgentApiError,
  cancelRun,
  decideApproval,
  getAgent,
  getRun,
  getRunMessages,
  type Agent,
  type Run,
  type RunMessage,
  type ToolCall,
} from '@/lib/agents-api';
import type { EventSourceLike } from '@/lib/run-stream';
import { RunView } from './run-view';

vi.mock('@/lib/agents-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agents-api')>()),
  cancelRun: vi.fn(),
  decideApproval: vi.fn(),
  getAgent: vi.fn(),
  getRun: vi.fn(),
  getRunMessages: vi.fn(),
}));

let user = { capabilities: ['agents:read', 'agents:run'], email: 'ada@example.com', name: 'Ada' };
vi.mock('@/lib/current-user', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/current-user')>()),
  useCurrentUser: () => user,
}));

class FakeEventSource implements EventSourceLike {
  static all: FakeEventSource[] = [];
  readyState = 0;
  onerror: ((event: Event) => void) | null = null;
  private listeners = new Map<string, Array<(event: MessageEvent) => void>>();
  constructor(readonly url: string) {
    FakeEventSource.all.push(this);
  }
  addEventListener(type: string, listener: (event: MessageEvent) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  close() {
    this.readyState = 2;
  }
  emit(type: string, data: unknown) {
    act(() => {
      for (const l of this.listeners.get(type) ?? [])
        l(new MessageEvent(type, { data: JSON.stringify(data) }));
    });
  }
}
const factory = (url: string) => new FakeEventSource(url);

const RUN: Run = {
  id: 'r1',
  agentId: 'a1',
  agentVersion: 3,
  definition: {} as Run['definition'],
  triggerKind: 'manual',
  triggeredBy: 'ada@example.com',
  mode: 'task',
  status: 'succeeded',
  input: { text: 'Who owns checkout?' },
  output: { text: 'payments' },
  error: null,
  inputTokens: 1200,
  outputTokens: 300,
  steps: 2,
  cancelRequested: false,
  warnings: [],
  triggerId: null,
  sourceRunId: null,
  chainDepth: 0,
  createdAt: '2026-10-04T10:00:00.000Z',
  startedAt: '2026-10-04T10:00:01.000Z',
  finishedAt: '2026-10-04T10:00:05.500Z',
  updatedAt: '2026-10-04T10:00:05.500Z',
};

const message = (seq: number, content: RunMessage['content']): RunMessage => ({
  runId: 'r1',
  seq,
  role: content.role,
  content,
  createdAt: '2026-10-04T10:00:02Z',
});

const MESSAGES: RunMessage[] = [
  message(0, { role: 'user', content: 'Who owns checkout?' }),
  message(1, {
    role: 'assistant',
    content: [
      {
        type: 'tool-call',
        toolCallId: 'c1',
        toolName: 'graph__find_owners',
        input: { id: 'checkout' },
      },
    ],
  }),
  message(2, {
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
  message(3, { role: 'assistant', content: [{ type: 'text', text: 'The payments team.' }] }),
];

const CALL = {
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
  input: { id: 'checkout' },
  output: { owners: ['payments'] },
  outputTruncated: false,
  error: null,
  approvalId: null,
  approval: null,
  startedAt: '2026-10-04T10:00:02.000Z',
  finishedAt: '2026-10-04T10:00:02.120Z',
} as ToolCall;

beforeEach(() => {
  vi.clearAllMocks();
  FakeEventSource.all = [];
  user = { capabilities: ['agents:read', 'agents:run'], email: 'ada@example.com', name: 'Ada' };
  vi.mocked(getRun).mockResolvedValue(RUN);
  vi.mocked(getRunMessages).mockResolvedValue({ messages: MESSAGES, toolCalls: [CALL] });
  vi.mocked(getAgent).mockResolvedValue({ id: 'a1', name: 'Graph assistant' } as Agent);
});

const view = () => renderWithQuery(<RunView runId="r1" createEventSource={factory} />);

describe('RunView', () => {
  it('shows who ran which agent version, how it went and what it cost', async () => {
    view();
    expect(await screen.findByRole('link', { name: 'Graph assistant' })).toHaveAttribute(
      'href',
      '/ai/agents/a1',
    );
    expect(screen.getByText('Succeeded')).toBeInTheDocument();
    expect(screen.getByText('v3')).toBeInTheDocument();
    expect(screen.getByText('ada@example.com')).toBeInTheDocument();
    expect(screen.getByText('1,500')).toBeInTheDocument(); // tokens
    expect(screen.getByText('5 s')).toBeInTheDocument(); // started → finished, as Activity shows it
  });

  it('shows the transcript with each call’s audit detail', async () => {
    view();
    expect(await screen.findByText('The payments team.')).toBeInTheDocument();
    expect(screen.getByText('graph.find_owners')).toBeInTheDocument();
    expect(screen.getByText(/graph · read · policy allow · decision allow/)).toBeInTheDocument();
    expect(screen.getByText(/done · 120 ms/)).toBeInTheDocument();
  });

  it('follows a run that is still going', async () => {
    vi.mocked(getRun).mockResolvedValue({ ...RUN, status: 'running', finishedAt: null });
    vi.mocked(getRunMessages).mockResolvedValue({ messages: MESSAGES.slice(0, 1), toolCalls: [] });
    view();
    await screen.findByText('Who owns checkout?');
    await waitFor(() => expect(FakeEventSource.all).toHaveLength(1));
    const source = FakeEventSource.all[0]!;
    source.emit('message', MESSAGES[3]);
    source.emit('run', RUN);
    expect(await screen.findByText('The payments team.')).toBeInTheDocument();
    expect(screen.getByText('Succeeded')).toBeInTheDocument();
  });

  // The run list is visible to everyone who can read agents; what a run said
  // is for its starter, the agent's author and admins.
  it('says the content is hidden instead of showing an empty transcript', async () => {
    vi.mocked(getRun).mockResolvedValue({ ...RUN, input: null, output: null, contentHidden: true });
    view();
    expect(await screen.findByText(/You can see that this run happened/)).toBeInTheDocument();
    expect(getRunMessages).not.toHaveBeenCalled();
    expect(FakeEventSource.all).toHaveLength(0);
  });

  it('lets the person who started a run stop it', async () => {
    vi.mocked(getRun).mockResolvedValue({ ...RUN, status: 'running', finishedAt: null });
    vi.mocked(cancelRun).mockResolvedValue({ ...RUN, status: 'running', cancelRequested: true });
    view();
    await userEvent.click(await screen.findByRole('button', { name: 'Stop run' }));
    expect(cancelRun).toHaveBeenCalledWith('r1');
  });

  it('does not offer Stop to someone else, or on a finished run', async () => {
    view();
    await screen.findByText('Succeeded');
    expect(screen.queryByRole('button', { name: 'Stop run' })).not.toBeInTheDocument();

    user = { ...user, email: 'someone@example.com' };
    vi.mocked(getRun).mockResolvedValue({ ...RUN, status: 'running', finishedAt: null });
    renderWithQuery(<RunView runId="r1" createEventSource={factory} />);
    await screen.findAllByText('Running');
    expect(screen.queryByRole('button', { name: 'Stop run' })).not.toBeInTheDocument();
  });

  it('shows why a run failed, and its warnings', async () => {
    vi.mocked(getRun).mockResolvedValue({
      ...RUN,
      status: 'failed',
      error: { code: 'STEP_LIMIT', message: 'The run reached its limit of 12 model steps.' },
      warnings: ['graph.graph_query needs approval before it runs.'],
    });
    view();
    expect(
      await screen.findByText('The run reached its limit of 12 model steps.'),
    ).toBeInTheDocument();
    expect(
      screen.getByText('graph.graph_query needs approval before it runs.'),
    ).toBeInTheDocument();
  });

  it('links a chained run to the run it followed', async () => {
    vi.mocked(getRun).mockResolvedValue({
      ...RUN,
      triggerKind: 'run_completed',
      triggeredBy: 'trigger:t1',
      triggerId: 't1',
      sourceRunId: 'r0',
      chainDepth: 1,
    });
    view();
    expect(await screen.findByRole('link', { name: 'r0' })).toHaveAttribute('href', '/ai/runs/r0');
    expect(screen.getByText('After run')).toBeInTheDocument();
    expect(screen.getByText('After another run')).toBeInTheDocument();
    expect(screen.queryByText('Started by')).not.toBeInTheDocument();
  });

  it('shows a waiting run’s banner on the run page', async () => {
    vi.mocked(getRun).mockResolvedValue({
      ...RUN,
      status: 'waiting_approval',
      finishedAt: null,
    });
    vi.mocked(getRunMessages).mockResolvedValue({
      messages: MESSAGES.slice(0, 2),
      toolCalls: [{ ...CALL, status: 'pending', approvalId: 'ap1' }],
    });
    view();
    expect(
      await screen.findByText('This run is waiting for a person to approve a tool call.'),
    ).toBeInTheDocument();
    expect(
      await screen.findByText('Waiting for an admin or the agent’s author to approve.'),
    ).toBeInTheDocument();
  });

  it('lets an approver decide from the run page, then refetches', async () => {
    user = { ...user, capabilities: ['agents:read', 'approvals:decide'] };
    vi.mocked(getRun).mockResolvedValue({ ...RUN, status: 'waiting_approval', finishedAt: null });
    vi.mocked(getRunMessages).mockResolvedValue({
      messages: MESSAGES.slice(0, 2),
      toolCalls: [{ ...CALL, status: 'pending', approvalId: 'ap1' }],
    });
    vi.mocked(decideApproval).mockResolvedValue({ approval: {} as never });
    view();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(decideApproval).toHaveBeenCalledWith('ap1', 'approve');
    await waitFor(() => expect(vi.mocked(getRunMessages).mock.calls.length).toBeGreaterThan(1));
  });

  it('lets the agent’s author decide', async () => {
    vi.mocked(getAgent).mockResolvedValue({
      id: 'a1',
      name: 'Graph assistant',
      createdBy: 'ada@example.com',
    } as Agent);
    vi.mocked(getRun).mockResolvedValue({ ...RUN, status: 'waiting_approval', finishedAt: null });
    vi.mocked(getRunMessages).mockResolvedValue({
      messages: MESSAGES.slice(0, 2),
      toolCalls: [{ ...CALL, status: 'pending', approvalId: 'ap1' }],
    });
    view();
    expect(await screen.findByRole('button', { name: 'Approve' })).toBeInTheDocument();
  });

  it('offers no decision to the agent’s author without agents:run', async () => {
    user = { ...user, capabilities: ['agents:read'] };
    vi.mocked(getAgent).mockResolvedValue({
      id: 'a1',
      name: 'Graph assistant',
      createdBy: 'ada@example.com',
    } as Agent);
    vi.mocked(getRun).mockResolvedValue({ ...RUN, status: 'waiting_approval', finishedAt: null });
    vi.mocked(getRunMessages).mockResolvedValue({
      messages: MESSAGES.slice(0, 2),
      toolCalls: [{ ...CALL, status: 'pending', approvalId: 'ap1' }],
    });
    view();
    expect(
      await screen.findByText('Waiting for an admin or the agent’s author to approve.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
  });

  it('says so when the run does not exist', async () => {
    vi.mocked(getRun).mockRejectedValue(
      new AgentApiError('Run r1 not found', { status: 404, code: 'NOT_FOUND' }),
    );
    view();
    expect(await screen.findByText('Run not found')).toBeInTheDocument();
  });
});
