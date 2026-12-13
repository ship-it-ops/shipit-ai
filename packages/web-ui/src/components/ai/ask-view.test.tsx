import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithQuery } from '@/test/render-with-query';
import { listAgents, type Agent } from '@/lib/agents-api';
import { AskView } from './ask-view';

vi.mock('@/lib/agents-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agents-api')>()),
  listAgents: vi.fn(),
}));
vi.mock('@/lib/current-user', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/current-user')>()),
  useCurrentUser: () => ({ capabilities: ['agents:read', 'agents:run'], name: 'Ada Lovelace' }),
}));
// The conversation itself is covered by agent-chat.test.tsx.
vi.mock('./agent-chat', () => ({
  AgentChat: ({ agentId, draft }: { agentId: string; draft?: boolean }) => (
    <div data-testid="chat">
      chat with {agentId} {draft ? 'draft' : 'published'}
    </div>
  ),
}));
vi.mock('@ship-it-ui/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ship-it-ui/ui')>();
  return {
    ...actual,
    Select: ({
      options,
      value,
      onValueChange,
      'aria-label': ariaLabel,
    }: {
      options: Array<{ value: string; label: string }>;
      value?: string;
      onValueChange?: (v: string) => void;
      'aria-label'?: string;
    }) => (
      <select
        aria-label={ariaLabel}
        value={value}
        onChange={(e) => onValueChange?.(e.target.value)}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    ),
  };
});

const agent = (patch: Partial<Agent>) =>
  ({
    id: 'a1',
    slug: 'triage',
    name: 'Triage',
    description: '',
    enabled: true,
    publishedVersion: 1,
    ...patch,
  }) as Agent;

describe('AskView', () => {
  beforeEach(() => vi.mocked(listAgents).mockReset());

  it('talks to the built-in Graph assistant by default', async () => {
    vi.mocked(listAgents).mockResolvedValue({
      items: [
        agent({}),
        agent({ id: 'g1', slug: 'graph-assistant', name: 'Graph assistant', builtin: true }),
      ],
      total: 2,
    });
    renderWithQuery(<AskView />);
    expect(await screen.findByTestId('chat')).toHaveTextContent('chat with g1 published');
  });

  it('switches to another agent', async () => {
    vi.mocked(listAgents).mockResolvedValue({
      items: [agent({}), agent({ id: 'g1', slug: 'graph-assistant', name: 'Graph assistant' })],
      total: 2,
    });
    renderWithQuery(<AskView />);
    await userEvent.selectOptions(await screen.findByLabelText('Agent'), 'a1');
    expect(screen.getByTestId('chat')).toHaveTextContent('chat with a1');
  });

  // Ask runs published versions; a draft-only or switched-off agent cannot answer.
  it('offers only agents that are published and on', async () => {
    vi.mocked(listAgents).mockResolvedValue({
      items: [
        agent({ id: 'g1', slug: 'graph-assistant', name: 'Graph assistant' }),
        agent({ id: 'd1', name: 'Draft only', publishedVersion: null }),
        agent({ id: 'o1', name: 'Switched off', enabled: false }),
      ],
      total: 3,
    });
    renderWithQuery(<AskView />);
    await screen.findByTestId('chat');
    expect(screen.queryByRole('option', { name: 'Draft only' })).not.toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Switched off' })).not.toBeInTheDocument();
  });

  it('says when there is no agent to ask', async () => {
    vi.mocked(listAgents).mockResolvedValue({
      items: [agent({ publishedVersion: null })],
      total: 1,
    });
    renderWithQuery(<AskView />);
    expect(await screen.findByText('No agent to ask yet')).toBeInTheDocument();
  });
});
