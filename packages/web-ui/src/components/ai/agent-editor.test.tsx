import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithQuery } from '@/test/render-with-query';
import {
  AgentApiError,
  archiveAgent,
  createAgent,
  fetchModels,
  fetchTools,
  getAgent,
  listAgentVersions,
  listRuns,
  publishAgent,
  updateAgent,
  type Agent,
} from '@/lib/agents-api';
import { AgentEditor } from './agent-editor';

vi.mock('@/lib/agents-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agents-api')>()),
  archiveAgent: vi.fn(),
  createAgent: vi.fn(),
  fetchModels: vi.fn(),
  fetchTools: vi.fn(),
  getAgent: vi.fn(),
  listAgentVersions: vi.fn(),
  listRuns: vi.fn(),
  publishAgent: vi.fn(),
  updateAgent: vi.fn(),
}));

const router = { push: vi.fn(), replace: vi.fn() };
vi.mock('next/navigation', () => ({ useRouter: () => router }));

let capabilities: string[] = ['*'];
vi.mock('@/lib/current-user', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/current-user')>()),
  useCurrentUser: () => ({ capabilities, email: 'a@example.com', name: 'Ada' }),
}));

vi.mock('@ship-it-ui/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ship-it-ui/ui')>();
  return {
    ...actual,
    Select: ({
      options,
      value,
      onValueChange,
      disabled,
      'aria-label': ariaLabel,
    }: {
      options: Array<{ value: string; label: string }>;
      value?: string;
      onValueChange?: (v: string) => void;
      disabled?: boolean;
      'aria-label'?: string;
    }) => (
      <select
        aria-label={ariaLabel}
        value={value}
        disabled={disabled}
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

const AGENT: Agent = {
  id: 'a1',
  slug: 'triage',
  name: 'Triage',
  description: 'Sorts incidents.',
  ownerTeamId: null,
  enabled: true,
  builtin: false,
  draftDefinition: {
    instructions: 'Sort incidents.',
    model: 'gemini',
    limits: { maxSteps: 12, maxTokens: 200_000, timeoutSeconds: 300, dailyTokens: 2_000_000 },
    grants: { services: { graph: { read: 'allow', write: 'off', delete: 'off' } }, tools: {} },
    output: { schema: null },
  },
  publishedVersion: 2,
  revision: 5,
  createdBy: 'a@example.com',
  updatedBy: 'a@example.com',
  createdAt: '2026-10-01T00:00:00Z',
  updatedAt: '2026-10-03T00:00:00Z',
  archivedAt: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  capabilities = ['*'];
  vi.mocked(fetchModels).mockResolvedValue({
    defaultModel: 'gemini',
    models: [
      {
        key: 'gemini',
        label: 'Gemini 3.8 Flash',
        family: 'gemini',
        contextWindow: 1_000_000,
        tools: true,
      },
    ],
  });
  vi.mocked(fetchTools).mockResolvedValue({
    tools: [
      {
        id: 'graph.find_owners',
        service: 'graph',
        effect: 'read',
        description: 'Owners.',
        source: 'builtin',
      },
    ],
  });
  vi.mocked(getAgent).mockResolvedValue(AGENT);
  vi.mocked(listAgentVersions).mockResolvedValue({
    items: [
      {
        agentId: 'a1',
        version: 2,
        definition: AGENT.draftDefinition,
        note: '',
        createdBy: 'a@example.com',
        createdAt: '2026-10-02T00:00:00Z',
      },
    ],
  });
  vi.mocked(listRuns).mockResolvedValue({ items: [], total: 0 });
});

describe('AgentEditor, new agent', () => {
  it('creates the agent and moves to its page', async () => {
    vi.mocked(createAgent).mockResolvedValue({ ...AGENT, id: 'a9' });
    renderWithQuery(<AgentEditor agentId={null} />);
    await userEvent.type(await screen.findByLabelText('Name'), 'Triage');
    await userEvent.type(screen.getByLabelText('Instructions'), 'Sort incidents.');
    await userEvent.click(screen.getByRole('button', { name: 'Create agent' }));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/ai/agents/a9'));
    expect(vi.mocked(createAgent).mock.calls[0]![0]).toMatchObject({
      slug: 'triage',
      name: 'Triage',
      definition: { instructions: 'Sort incidents.', model: 'gemini' },
    });
  });
});

describe('AgentEditor, existing agent', () => {
  it('saves the draft with the revision it loaded', async () => {
    vi.mocked(updateAgent).mockResolvedValue({ ...AGENT, name: 'Triage 2', revision: 6 });
    renderWithQuery(<AgentEditor agentId="a1" />);
    const name = await screen.findByLabelText('Name');
    const save = screen.getByRole('button', { name: 'Save draft' });
    expect(save).toBeDisabled();
    await userEvent.type(name, ' 2');
    await userEvent.click(save);
    expect(await screen.findByText('Draft saved.')).toBeInTheDocument();
    expect(updateAgent).toHaveBeenCalledWith('a1', 5, {
      name: 'Triage 2',
      description: 'Sorts incidents.',
      enabled: true,
      definition: AGENT.draftDefinition,
    });
    expect(save).toBeDisabled();
  });

  // Two people editing the same agent: the second save is refused, not merged.
  it('reports a conflicting save and reloads the other person’s version', async () => {
    vi.mocked(updateAgent).mockRejectedValue(
      new AgentApiError('changed', { status: 409, code: 'VERSION_CONFLICT', serverRevision: 7 }),
    );
    renderWithQuery(<AgentEditor agentId="a1" />);
    await userEvent.type(await screen.findByLabelText('Name'), ' mine');
    await userEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(await screen.findByText(/Someone else saved this agent/)).toBeInTheDocument();

    vi.mocked(getAgent).mockResolvedValue({ ...AGENT, name: 'Theirs', revision: 7 });
    await userEvent.click(screen.getByRole('button', { name: 'Reload' }));
    await waitFor(() => expect(screen.getByLabelText('Name')).toHaveValue('Theirs'));
    expect(screen.queryByText(/Someone else saved this agent/)).not.toBeInTheDocument();
  });

  it('shows validation messages on their fields', async () => {
    vi.mocked(updateAgent).mockRejectedValue(
      new AgentApiError('instructions are required', {
        status: 400,
        code: 'VALIDATION_ERROR',
        issues: [
          {
            path: 'definition.instructions',
            code: 'too_small',
            message: 'instructions are required',
          },
        ],
      }),
    );
    renderWithQuery(<AgentEditor agentId="a1" />);
    await userEvent.clear(await screen.findByLabelText('Instructions'));
    await userEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(await screen.findAllByText('instructions are required')).not.toHaveLength(0);

    // The message is about what was sent; it goes once the form changes.
    await userEvent.type(screen.getByLabelText('Instructions'), 'Sort incidents.');
    expect(screen.queryByText('instructions are required')).not.toBeInTheDocument();
  });

  it('publishes the saved draft after showing what changes', async () => {
    vi.mocked(getAgent).mockResolvedValue({
      ...AGENT,
      draftDefinition: { ...AGENT.draftDefinition, instructions: 'Sort incidents quickly.' },
    });
    vi.mocked(publishAgent).mockResolvedValue({
      agent: { ...AGENT, publishedVersion: 3, revision: 6 },
      version: {
        agentId: 'a1',
        version: 3,
        definition: AGENT.draftDefinition,
        note: '',
        createdBy: 'a@example.com',
        createdAt: '',
      },
    });
    renderWithQuery(<AgentEditor agentId="a1" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Publish…' }));
    expect(await screen.findByRole('row', { name: /Instructions/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Publish v3' }));
    expect(await screen.findByText('Published v3.')).toBeInTheDocument();
    expect(publishAgent).toHaveBeenCalledWith('a1', 5, undefined);
  });

  it('asks for a save before publishing unsaved changes', async () => {
    renderWithQuery(<AgentEditor agentId="a1" />);
    await userEvent.type(await screen.findByLabelText('Name'), ' 2');
    expect(screen.getByRole('button', { name: 'Publish…' })).toBeDisabled();
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
  });

  it('archives after confirming', async () => {
    vi.mocked(archiveAgent).mockResolvedValue(undefined);
    renderWithQuery(<AgentEditor agentId="a1" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Archive…' }));
    await userEvent.click(screen.getByRole('button', { name: 'Archive agent' }));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/ai/agents'));
    expect(archiveAgent).toHaveBeenCalledWith('a1', 5);
  });

  it('offers the Triggers tab only to someone who may edit agents', async () => {
    const { unmount } = renderWithQuery(<AgentEditor agentId="a1" />);
    await screen.findByLabelText('Name');
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
      'Definition',
      'Triggers',
      'Runs',
      'Versions',
    ]);
    unmount();

    capabilities = ['agents:read'];
    renderWithQuery(<AgentEditor agentId="a1" />);
    await screen.findByLabelText('Name');
    expect(screen.queryByRole('tab', { name: 'Triggers' })).not.toBeInTheDocument();
  });

  it('does not offer archiving the built-in agent', async () => {
    vi.mocked(getAgent).mockResolvedValue({ ...AGENT, builtin: true });
    renderWithQuery(<AgentEditor agentId="a1" />);
    await screen.findByLabelText('Name');
    expect(screen.queryByRole('button', { name: 'Archive…' })).not.toBeInTheDocument();
  });

  it('is read-only without agents:write', async () => {
    capabilities = ['agents:read', 'agents:run'];
    renderWithQuery(<AgentEditor agentId="a1" />);
    expect(await screen.findByLabelText('Name')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save draft' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Publish…' })).not.toBeInTheDocument();
  });

  it('says so when the agent does not exist', async () => {
    vi.mocked(getAgent).mockRejectedValue(
      new AgentApiError('Agent nope not found', { status: 404, code: 'NOT_FOUND' }),
    );
    renderWithQuery(<AgentEditor agentId="nope" />);
    expect(await screen.findByText('Agent not found')).toBeInTheDocument();
  });
});
