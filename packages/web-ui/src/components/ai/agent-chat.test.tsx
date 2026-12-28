import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderWithQuery } from '@/test/render-with-query';
import {
  AgentApiError,
  cancelRun,
  decideApproval,
  getAgent,
  getRunMessages,
  sendRunMessage,
  startRun,
  type Agent,
  type Run,
  type ToolCall,
} from '@/lib/agents-api';
import type { EventSourceLike } from '@/lib/run-stream';
import { AgentChat } from './agent-chat';

vi.mock('@/lib/agents-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agents-api')>()),
  startRun: vi.fn(),
  sendRunMessage: vi.fn(),
  cancelRun: vi.fn(),
  decideApproval: vi.fn(),
  getAgent: vi.fn(),
  getRunMessages: vi.fn(),
}));

let user = { capabilities: ['agents:read'], email: 'ada@example.com' };
vi.mock('@/lib/current-user', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/current-user')>()),
  useCurrentUser: () => user,
}));

class FakeEventSource implements EventSourceLike {
  static last: FakeEventSource | null = null;
  readyState = 0;
  onerror: ((event: Event) => void) | null = null;
  private listeners = new Map<string, Array<(event: MessageEvent) => void>>();
  constructor(readonly url: string) {
    FakeEventSource.last = this;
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

const run = (patch: Partial<Run>) => ({ id: 'r1', status: 'queued', error: null, ...patch }) as Run;
const userMsg = (seq: number, text: string) => ({
  runId: 'r1',
  seq,
  role: 'user',
  content: { role: 'user', content: text },
  createdAt: '',
});
const answer = (seq: number, text: string) => ({
  runId: 'r1',
  seq,
  role: 'assistant',
  content: { role: 'assistant', content: [{ type: 'text', text }] },
  createdAt: '',
});

function setup(props: { draft?: boolean } = {}) {
  return renderWithQuery(
    <AgentChat
      agentId="a1"
      draft={props.draft}
      placeholder="Ask the agent"
      createEventSource={factory}
    />,
  );
}

async function ask(text: string) {
  await userEvent.type(screen.getByRole('textbox'), text);
  await userEvent.click(screen.getByRole('button', { name: /^ask$/i }));
}

describe('AgentChat', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    FakeEventSource.last = null;
    user = { capabilities: ['agents:read'], email: 'ada@example.com' };
    vi.mocked(getAgent).mockResolvedValue({ id: 'a1', createdBy: 'someone@example.com' } as Agent);
    vi.mocked(getRunMessages).mockResolvedValue({ messages: [], toolCalls: [] });
  });

  it('starts a chat run with the first question and shows the answer as it arrives', async () => {
    vi.mocked(startRun).mockResolvedValue(run({}));
    setup({ draft: true });
    await ask('Who owns checkout?');
    expect(startRun).toHaveBeenCalledWith('a1', {
      input: 'Who owns checkout?',
      mode: 'chat',
      draft: true,
    });
    await waitFor(() => expect(FakeEventSource.last?.url).toMatch(/\/api\/runs\/r1\/stream$/));
    const source = FakeEventSource.last!;
    source.emit('run', run({ status: 'running' }));
    source.emit('message', userMsg(0, 'Who owns checkout?'));
    source.emit('message', answer(1, 'The **payments** team.'));
    source.emit('run', run({ status: 'waiting_input' }));
    expect(screen.getByText('Who owns checkout?')).toBeInTheDocument();
    expect(screen.getByText('payments').tagName).toBe('STRONG');
  });

  it('sends a follow-up to the same run', async () => {
    vi.mocked(startRun).mockResolvedValue(run({}));
    vi.mocked(sendRunMessage).mockResolvedValue(run({ status: 'queued' }));
    setup();
    await ask('first');
    await waitFor(() => expect(FakeEventSource.last).not.toBeNull());
    FakeEventSource.last!.emit('run', run({ status: 'waiting_input' }));
    await ask('second');
    expect(sendRunMessage).toHaveBeenCalledWith('r1', 'second');
    expect(startRun).toHaveBeenCalledTimes(1);
  });

  // The API stores a follow-up and re-queues the run without telling the
  // stream, so for a moment (up to the stream's 15 s keepalive when the runner
  // is busy) the stream still says waiting_input.
  it('holds the composer and shows a follow-up until the run picks it up', async () => {
    vi.mocked(startRun).mockResolvedValue(run({}));
    vi.mocked(sendRunMessage).mockResolvedValue(
      run({ status: 'queued', updatedAt: '2026-12-12T10:00:02Z' }),
    );
    setup();
    await ask('first');
    await waitFor(() => expect(FakeEventSource.last).not.toBeNull());
    const source = FakeEventSource.last!;
    source.emit('message', userMsg(0, 'first'));
    source.emit('message', answer(1, 'One answer.'));
    source.emit('run', run({ status: 'waiting_input', updatedAt: '2026-12-12T10:00:01Z' }));

    await ask('second');
    expect(screen.getByText('second')).toBeInTheDocument();
    await userEvent.type(screen.getByRole('textbox'), 'third');
    expect(screen.getByRole('button', { name: /^ask$/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument();

    source.emit('run', run({ status: 'running', updatedAt: '2026-12-12T10:00:03Z' }));
    source.emit('message', userMsg(2, 'second'));
    source.emit('message', answer(3, 'Another answer.'));
    source.emit('run', run({ status: 'waiting_input', updatedAt: '2026-12-12T10:00:04Z' }));
    expect(screen.getAllByText('second')).toHaveLength(1);
    expect(screen.getByRole('button', { name: /^ask$/i })).toBeEnabled();
  });

  // AskBar submits on ⌘↵ even when its button is disabled.
  it('sends nothing from the keyboard while a question is on its way', async () => {
    vi.mocked(startRun).mockReturnValue(new Promise(() => {}));
    setup();
    await userEvent.type(screen.getByRole('textbox'), 'q');
    await userEvent.keyboard('{Meta>}{Enter}{/Meta}');
    await userEvent.keyboard('{Meta>}{Enter}{/Meta}');
    expect(startRun).toHaveBeenCalledTimes(1);
  });

  // A run keeps the definition it started with. After the author saves, a
  // follow-up in the same conversation would still test the old draft.
  it('starts a new conversation once the draft has been saved since', async () => {
    vi.mocked(startRun)
      .mockResolvedValueOnce(run({}))
      .mockResolvedValueOnce(run({ id: 'r2' }));
    const ui = (revision: number) => (
      <AgentChat agentId="a1" draft draftRevision={revision} createEventSource={factory} />
    );
    const { client, rerender } = renderWithQuery(ui(3));
    await ask('first');
    await waitFor(() => expect(FakeEventSource.last).not.toBeNull());
    FakeEventSource.last!.emit('run', run({ status: 'waiting_input' }));

    rerender(<QueryClientProvider client={client}>{ui(4)}</QueryClientProvider>);
    expect(
      screen.getByText(/the draft has changed since this conversation started/i),
    ).toBeInTheDocument();
    await ask('again');
    expect(sendRunMessage).not.toHaveBeenCalled();
    expect(startRun).toHaveBeenCalledTimes(2);
  });

  it('holds the composer while the agent works, and can stop it', async () => {
    vi.mocked(startRun).mockResolvedValue(run({}));
    vi.mocked(cancelRun).mockResolvedValue(run({ status: 'running', cancelRequested: true }));
    setup();
    await ask('q');
    await waitFor(() => expect(FakeEventSource.last).not.toBeNull());
    FakeEventSource.last!.emit('run', run({ status: 'running' }));
    await userEvent.type(screen.getByRole('textbox'), 'more');
    expect(screen.getByRole('button', { name: /^ask$/i })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(cancelRun).toHaveBeenCalledWith('r1');
  });

  it('explains a run that could not start', async () => {
    vi.mocked(startRun).mockRejectedValue(
      new AgentApiError('Agent features are not available on this server.', {
        status: 503,
        code: 'AI_UNAVAILABLE',
        checks: [
          { name: 'runner', ok: false, detail: 'No agent runner has checked in for 60 seconds.' },
        ],
      }),
    );
    setup();
    await ask('q');
    expect(
      await screen.findByText(/No agent runner has checked in for 60 seconds./),
    ).toBeInTheDocument();
  });

  it('shows why a run failed', async () => {
    vi.mocked(startRun).mockResolvedValue(run({}));
    setup();
    await ask('q');
    await waitFor(() => expect(FakeEventSource.last).not.toBeNull());
    FakeEventSource.last!.emit(
      'run',
      run({
        status: 'failed',
        error: { code: 'STEP_LIMIT', message: 'The run used all 12 steps.' },
      }),
    );
    expect(screen.getByText(/The run used all 12 steps./)).toBeInTheDocument();
  });

  it('starts over with New conversation', async () => {
    vi.mocked(startRun)
      .mockResolvedValueOnce(run({}))
      .mockResolvedValueOnce(run({ id: 'r2' }));
    setup();
    await ask('first');
    await waitFor(() => expect(FakeEventSource.last).not.toBeNull());
    FakeEventSource.last!.emit('run', run({ status: 'waiting_input' }));
    FakeEventSource.last!.emit('message', userMsg(0, 'first'));
    await userEvent.click(screen.getByRole('button', { name: 'New conversation' }));
    expect(screen.queryByText('first')).not.toBeInTheDocument();
    await ask('again');
    expect(startRun).toHaveBeenCalledTimes(2);
  });

  it('links to the full run', async () => {
    vi.mocked(startRun).mockResolvedValue(run({}));
    setup();
    await ask('q');
    expect(await screen.findByRole('link', { name: 'Open run' })).toHaveAttribute(
      'href',
      '/ai/runs/r1',
    );
  });

  it('holds the chat while the run waits for approval, keeping Stop', async () => {
    vi.mocked(startRun).mockResolvedValue(run({}));
    user = { capabilities: ['agents:read', 'approvals:decide'], email: 'ada@example.com' };
    vi.mocked(getRunMessages).mockResolvedValue({
      messages: [],
      toolCalls: [
        {
          id: 'tc1',
          runId: 'r1',
          callId: 'c1',
          toolId: 'github.create_issue',
          status: 'pending',
          approvalId: 'ap1',
          input: {},
        } as unknown as ToolCall,
      ],
    });
    setup();
    await ask('open an issue');
    await waitFor(() => expect(FakeEventSource.last).not.toBeNull());
    const source = FakeEventSource.last!;
    source.emit('message', userMsg(0, 'open an issue'));
    source.emit('message', {
      runId: 'r1',
      seq: 1,
      role: 'assistant',
      content: {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'c1',
            toolName: 'github__create_issue',
            input: {},
          },
        ],
      },
      createdAt: '',
    });
    source.emit('run', run({ status: 'waiting_approval' }));
    await userEvent.type(screen.getByRole('textbox'), 'more');
    expect(screen.getByRole('button', { name: /^ask$/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Approve' })).toBeInTheDocument();
  });

  it('goes on once the stream reports the run running after an approval', async () => {
    vi.mocked(startRun).mockResolvedValue(run({}));
    vi.mocked(decideApproval).mockResolvedValue({ approval: {} as never });
    user = { capabilities: ['agents:read', 'approvals:decide'], email: 'ada@example.com' };
    vi.mocked(getRunMessages).mockResolvedValue({
      messages: [],
      toolCalls: [
        {
          id: 'tc1',
          runId: 'r1',
          callId: 'c1',
          toolId: 'github.create_issue',
          status: 'pending',
          approvalId: 'ap1',
          input: {},
        } as unknown as ToolCall,
      ],
    });
    setup();
    await ask('open an issue');
    await waitFor(() => expect(FakeEventSource.last).not.toBeNull());
    const source = FakeEventSource.last!;
    source.emit('message', userMsg(0, 'open an issue'));
    source.emit('message', {
      runId: 'r1',
      seq: 1,
      role: 'assistant',
      content: {
        role: 'assistant',
        content: [
          { type: 'tool-call', toolCallId: 'c1', toolName: 'github__create_issue', input: {} },
        ],
      },
      createdAt: '',
    });
    source.emit('run', run({ status: 'waiting_approval' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(decideApproval).toHaveBeenCalledWith('ap1', 'approve');
    expect(screen.getByRole('button', { name: /^ask$/i })).toBeDisabled();

    source.emit('run', run({ status: 'running' }));
    expect(screen.getByRole('button', { name: /^ask$/i })).toBeDisabled(); // still working
    source.emit('message', answer(2, 'Done.'));
    source.emit('run', run({ status: 'waiting_input' }));
    await userEvent.type(screen.getByRole('textbox'), 'thanks');
    expect(screen.getByRole('button', { name: /^ask$/i })).toBeEnabled();
  });
});
