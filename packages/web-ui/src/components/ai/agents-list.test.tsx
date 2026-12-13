import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen } from '@testing-library/react';
import { axe } from 'vitest-axe';
import { renderWithQuery } from '@/test/render-with-query';
import { listAgents, type Agent } from '@/lib/agents-api';
import { AgentsList } from './agents-list';

vi.mock('@/lib/agents-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agents-api')>()),
  listAgents: vi.fn(),
}));

let capabilities: string[] = ['agents:read'];
vi.mock('@/lib/current-user', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/current-user')>()),
  useCurrentUser: () => ({ capabilities }),
}));

function agent(patch: Partial<Agent>): Agent {
  return {
    id: 'a1',
    slug: 'triage',
    name: 'Triage',
    description: 'Sorts new incidents.',
    ownerTeamId: null,
    enabled: true,
    builtin: false,
    draftDefinition: {
      instructions: 'x',
      model: 'gemini',
      limits: { maxSteps: 10, maxTokens: 100_000, timeoutSeconds: 300, dailyTokens: 1_000_000 },
      grants: { services: {}, tools: {} },
      output: { schema: null },
    },
    publishedVersion: 2,
    revision: 5,
    createdBy: 'a@example.com',
    updatedBy: 'a@example.com',
    createdAt: '2026-10-01T00:00:00Z',
    updatedAt: '2026-10-03T00:00:00Z',
    archivedAt: null,
    ...patch,
  };
}

describe('AgentsList', () => {
  beforeEach(() => {
    capabilities = ['agents:read'];
    vi.mocked(listAgents).mockReset();
  });

  it('lists agents with their model, published version and state', async () => {
    vi.mocked(listAgents).mockResolvedValue({
      items: [
        agent({}),
        agent({
          id: 'a2',
          slug: 'graph-assistant',
          name: 'Graph assistant',
          builtin: true,
          publishedVersion: 1,
        }),
        agent({
          id: 'a3',
          slug: 'draft',
          name: 'Draft agent',
          publishedVersion: null,
          enabled: false,
        }),
      ],
      total: 3,
    });
    renderWithQuery(<AgentsList />);
    const link = await screen.findByRole('link', { name: 'Triage' });
    expect(link).toHaveAttribute('href', '/ai/agents/a1');
    expect(screen.getByText('v2')).toBeInTheDocument();
    expect(screen.getByText('Built-in')).toBeInTheDocument();
    expect(screen.getByText('Not published')).toBeInTheDocument();
    expect(screen.getByText('Off')).toBeInTheDocument();
  });

  it('offers New agent only to people who may write agents', async () => {
    vi.mocked(listAgents).mockResolvedValue({ items: [agent({})], total: 1 });
    const { unmount } = renderWithQuery(<AgentsList />);
    await screen.findByRole('link', { name: 'Triage' });
    expect(screen.queryByRole('link', { name: 'New agent' })).not.toBeInTheDocument();
    unmount();

    capabilities = ['*'];
    renderWithQuery(<AgentsList />);
    expect(await screen.findByRole('link', { name: 'New agent' })).toHaveAttribute(
      'href',
      '/ai/agents/new',
    );
  });

  it('says there are no agents yet', async () => {
    vi.mocked(listAgents).mockResolvedValue({ items: [], total: 0 });
    renderWithQuery(<AgentsList />);
    expect(await screen.findByText('No agents yet')).toBeInTheDocument();
  });

  it('shows the error when the list cannot be read', async () => {
    vi.mocked(listAgents).mockRejectedValue(
      new Error('The agent store is not reachable right now.'),
    );
    renderWithQuery(<AgentsList />);
    expect(
      await screen.findByText('The agent store is not reachable right now.'),
    ).toBeInTheDocument();
  });

  it('has no axe violations', async () => {
    vi.mocked(listAgents).mockResolvedValue({ items: [agent({})], total: 1 });
    const { container } = renderWithQuery(<AgentsList />);
    await screen.findByRole('link', { name: 'Triage' });
    expect(await axe(container)).toHaveNoViolations();
  });
});
