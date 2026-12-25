import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen } from '@testing-library/react';
import { renderWithQuery } from '@/test/render-with-query';
import { listAgentVersions, listRuns, type Run } from '@/lib/agents-api';
import { AgentRuns, AgentVersions } from './agent-tabs';

vi.mock('@/lib/agents-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agents-api')>()),
  listAgentVersions: vi.fn(),
  listRuns: vi.fn(),
}));

const RUN = {
  id: 'r1',
  agentId: 'a1',
  agentVersion: null,
  triggerKind: 'manual',
  triggeredBy: 'a@example.com',
  mode: 'chat',
  status: 'succeeded',
  inputTokens: 1200,
  outputTokens: 300,
  steps: 3,
  createdAt: '2026-10-04T10:00:00Z',
} as Run;

describe('AgentVersions', () => {
  beforeEach(() => vi.mocked(listAgentVersions).mockReset());

  it('lists versions newest first and marks the published one', async () => {
    vi.mocked(listAgentVersions).mockResolvedValue({
      items: [
        {
          agentId: 'a1',
          version: 1,
          note: 'first',
          createdBy: 'a@example.com',
          createdAt: '2026-10-01T00:00:00Z',
        },
        {
          agentId: 'a1',
          version: 2,
          note: '',
          createdBy: 'b@example.com',
          createdAt: '2026-10-02T00:00:00Z',
        },
      ] as never,
    });
    renderWithQuery(<AgentVersions agentId="a1" publishedVersion={2} />);
    const rows = await screen.findAllByRole('row');
    expect(rows[1]).toHaveTextContent('v2');
    expect(rows[1]).toHaveTextContent('Published');
    expect(rows[2]).toHaveTextContent('first');
  });

  it('says when nothing is published yet', async () => {
    vi.mocked(listAgentVersions).mockResolvedValue({ items: [] });
    renderWithQuery(<AgentVersions agentId="a1" publishedVersion={null} />);
    expect(await screen.findByText('Not published yet')).toBeInTheDocument();
  });
});

describe('AgentRuns', () => {
  beforeEach(() => vi.mocked(listRuns).mockReset());

  it('lists the agent’s runs, each linking to its transcript', async () => {
    vi.mocked(listRuns).mockResolvedValue({
      items: [RUN, { ...RUN, id: 'r2', agentVersion: 3, status: 'failed' }],
      total: 2,
    });
    renderWithQuery(<AgentRuns agentId="a1" />);
    expect(await screen.findByText('Succeeded')).toBeInTheDocument();
    expect(screen.getByText('Draft')).toBeInTheDocument();
    expect(screen.getByText('v3')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'Open' })[0]).toHaveAttribute('href', '/ai/runs/r1');
    expect(vi.mocked(listRuns)).toHaveBeenCalledWith({ agentId: 'a1', limit: 50 });
  });

  it('says what started each run, naming only a person', async () => {
    vi.mocked(listRuns).mockResolvedValue({
      items: [RUN, { ...RUN, id: 'r2', triggerKind: 'schedule', triggeredBy: 'trigger:t1' }],
      total: 2,
    });
    renderWithQuery(<AgentRuns agentId="a1" />);
    expect(await screen.findByText('Schedule')).toBeInTheDocument();
    expect(screen.getByText('Run by hand')).toBeInTheDocument();
    expect(screen.getByText('a@example.com')).toBeInTheDocument();
    expect(screen.queryByText(/trigger:/)).not.toBeInTheDocument();
  });

  it('says when the agent has not run', async () => {
    vi.mocked(listRuns).mockResolvedValue({ items: [], total: 0 });
    renderWithQuery(<AgentRuns agentId="a1" />);
    expect(await screen.findByText('No runs yet')).toBeInTheDocument();
  });
});
