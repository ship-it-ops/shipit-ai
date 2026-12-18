import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import { renderWithQuery } from '@/test/render-with-query';
import { fetchAiStatus, type Agent } from '@/lib/agents-api';
import { TestPanel } from './test-panel';

vi.mock('@/lib/agents-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agents-api')>()),
  fetchAiStatus: vi.fn(),
}));
let capabilities: string[] = ['*'];
vi.mock('@/lib/current-user', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/current-user')>()),
  useCurrentUser: () => ({ capabilities, name: 'Ada Lovelace' }),
}));
vi.mock('./agent-chat', () => ({
  AgentChat: ({
    agentId,
    draft,
    draftRevision,
  }: {
    agentId: string;
    draft?: boolean;
    draftRevision?: number;
  }) => (
    <div data-testid="chat">
      chat with {agentId} {draft ? 'draft' : 'published'} at revision {String(draftRevision)}
    </div>
  ),
}));

const AGENT = { id: 'a1', name: 'Triage', enabled: true, revision: 3 } as Agent;

describe('TestPanel', () => {
  beforeEach(() => {
    capabilities = ['*'];
    vi.mocked(fetchAiStatus).mockResolvedValue({
      available: true,
      definitionsAvailable: true,
      checks: [],
    });
  });

  it('chats with the saved draft', async () => {
    renderWithQuery(<TestPanel agent={AGENT} />);
    expect(await screen.findByTestId('chat')).toHaveTextContent('chat with a1 draft');
  });

  // A run keeps the definition it started with; the chat needs the draft's
  // revision to notice that the author has saved since.
  it('tells the chat which revision of the draft is saved', async () => {
    renderWithQuery(<TestPanel agent={AGENT} />);
    expect(await screen.findByTestId('chat')).toHaveTextContent('at revision 3');
  });

  it('keeps a conversation in progress when agents stop being available', async () => {
    const { client } = renderWithQuery(<TestPanel agent={AGENT} />);
    await screen.findByTestId('chat');
    // A conversation starts after the first status answer has reached the
    // panel (React Query delivers it on a timer).
    await waitFor(() => expect(client.getQueryState(['ai', 'status'])?.status).toBe('success'));
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

    vi.mocked(fetchAiStatus).mockResolvedValue({
      available: false,
      definitionsAvailable: true,
      checks: [
        { name: 'runner', ok: false, detail: 'No agent runner has checked in for 60 seconds.' },
      ],
    });
    await act(() => client.refetchQueries({ queryKey: ['ai', 'status'] }));

    expect(
      await screen.findByText('No agent runner has checked in for 60 seconds.'),
    ).toBeInTheDocument();
    expect(screen.getByTestId('chat')).toBeInTheDocument();
  });

  it('names what is missing when agents cannot run', async () => {
    vi.mocked(fetchAiStatus).mockResolvedValue({
      available: false,
      definitionsAvailable: true,
      checks: [
        { name: 'database', ok: true, detail: 'The database is reachable.' },
        { name: 'runner', ok: false, detail: 'No agent runner has checked in for 60 seconds.' },
        { name: 'key', ok: false, detail: 'No platform key.', optional: true },
      ],
    });
    renderWithQuery(<TestPanel agent={AGENT} />);
    expect(
      await screen.findByText('No agent runner has checked in for 60 seconds.'),
    ).toBeInTheDocument();
    expect(screen.queryByTestId('chat')).not.toBeInTheDocument();
    expect(screen.queryByText('The database is reachable.')).not.toBeInTheDocument();
    expect(screen.queryByText('No platform key.')).not.toBeInTheDocument();
  });

  // A draft run is part of editing: it needs agents:write as well as agents:run.
  it('is not shown to someone who cannot edit the agent', () => {
    capabilities = ['agents:read', 'agents:run'];
    const { container } = renderWithQuery(<TestPanel agent={AGENT} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('says a switched-off agent cannot be tested', async () => {
    renderWithQuery(<TestPanel agent={{ ...AGENT, enabled: false }} />);
    expect(await screen.findByText(/This agent is off/)).toBeInTheDocument();
  });
});
