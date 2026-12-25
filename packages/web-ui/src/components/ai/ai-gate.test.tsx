import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'vitest-axe';
import { renderWithQuery } from '@/test/render-with-query';
import { fetchAiStatus, type AiStatus } from '@/lib/agents-api';
import { AiGate } from './ai-gate';

vi.mock('@/lib/agents-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agents-api')>()),
  fetchAiStatus: vi.fn(),
}));

const ALL_OK: AiStatus = {
  available: true,
  definitionsAvailable: true,
  checks: [
    { name: 'enabled', ok: true, detail: 'Agent features are on.' },
    { name: 'database', ok: true, detail: 'The database is reachable.' },
  ],
};

const NO_RUNNER: AiStatus = {
  available: false,
  definitionsAvailable: true,
  checks: [
    { name: 'database', ok: true, detail: 'The database is reachable.' },
    { name: 'runner', ok: false, detail: 'No agent runner has checked in for 60 seconds.' },
  ],
};

const NO_DATABASE: AiStatus = {
  available: false,
  definitionsAvailable: false,
  checks: [
    { name: 'database', ok: false, detail: 'No database is configured (ai.database.url).' },
    { name: 'runner', ok: false, detail: 'No agent runner has checked in for 60 seconds.' },
  ],
};

describe('AiGate', () => {
  beforeEach(() => vi.mocked(fetchAiStatus).mockReset());

  it('shows the page when what it needs is in place', async () => {
    vi.mocked(fetchAiStatus).mockResolvedValue(ALL_OK);
    renderWithQuery(<AiGate need="runs">page body</AiGate>);
    expect(await screen.findByText('page body')).toBeInTheDocument();
  });

  // Editing definitions only needs the database; a page that runs agents
  // also needs a runner and a model.
  it('lets a definitions page through without a runner', async () => {
    vi.mocked(fetchAiStatus).mockResolvedValue(NO_RUNNER);
    renderWithQuery(<AiGate need="definitions">editor</AiGate>);
    expect(await screen.findByText('editor')).toBeInTheDocument();
  });

  it('names each missing prerequisite instead of the page', async () => {
    vi.mocked(fetchAiStatus).mockResolvedValue(NO_DATABASE);
    renderWithQuery(<AiGate need="definitions">editor</AiGate>);
    expect(await screen.findByText('Agents are not available yet')).toBeInTheDocument();
    expect(screen.getByText('No database is configured (ai.database.url).')).toBeInTheDocument();
    expect(screen.getByText('No agent runner has checked in for 60 seconds.')).toBeInTheDocument();
    expect(screen.queryByText('editor')).not.toBeInTheDocument();
  });

  it('blocks a page that runs agents when the runner is missing', async () => {
    vi.mocked(fetchAiStatus).mockResolvedValue(NO_RUNNER);
    renderWithQuery(<AiGate need="runs">ask</AiGate>);
    expect(
      await screen.findByText('No agent runner has checked in for 60 seconds.'),
    ).toBeInTheDocument();
    expect(screen.queryByText('ask')).not.toBeInTheDocument();
    // What is in place is listed too, so the reader sees what is left to do.
    expect(screen.getByText('The database is reachable.')).toBeInTheDocument();
  });

  it('offers a retry when the status itself cannot be read', async () => {
    vi.mocked(fetchAiStatus).mockRejectedValueOnce(new Error('network down'));
    vi.mocked(fetchAiStatus).mockResolvedValueOnce(ALL_OK);
    renderWithQuery(<AiGate need="runs">page body</AiGate>);
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('page body')).toBeInTheDocument();
  });

  // The status is polled every 30 seconds. A poll that fails once the page is
  // in use (the api-server restarting, a 502, a dropped connection) must not
  // take the page away: it would throw away what the person has typed.
  it('keeps the page and what was typed in it when a later status check fails', async () => {
    vi.mocked(fetchAiStatus).mockResolvedValueOnce(ALL_OK);
    const { client } = renderWithQuery(
      <AiGate need="definitions">
        <input aria-label="Instructions" />
      </AiGate>,
    );
    await userEvent.type(await screen.findByLabelText('Instructions'), 'half-written');

    vi.mocked(fetchAiStatus).mockRejectedValueOnce(new Error('502'));
    await act(() => client.refetchQueries({ queryKey: ['ai', 'status'] }));

    // React Query tells the component on a timer, after the refetch settles.
    expect(await screen.findByText(/could not re-check agent features/i)).toBeInTheDocument();
    expect(screen.getByLabelText('Instructions')).toHaveValue('half-written');
  });

  // A runner heartbeat gap or a Redis restart while someone is mid-conversation
  // on Ask: say what is missing, but leave the conversation where it is.
  it('keeps the page and names what went missing when a prerequisite goes away later', async () => {
    vi.mocked(fetchAiStatus).mockResolvedValueOnce(ALL_OK);
    const { client } = renderWithQuery(
      <AiGate need="runs">
        <input aria-label="Question" />
      </AiGate>,
    );
    await userEvent.type(await screen.findByLabelText('Question'), 'who owns checkout');

    vi.mocked(fetchAiStatus).mockResolvedValueOnce(NO_RUNNER);
    await act(() => client.refetchQueries({ queryKey: ['ai', 'status'] }));

    expect(
      await screen.findByText('No agent runner has checked in for 60 seconds.'),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('Question')).toHaveValue('who owns checkout');
  });

  it('does not list the optional key check as a missing prerequisite', async () => {
    const noKey = {
      name: 'key',
      ok: false,
      detail: 'SHIPIT_AGENT_PLATFORM_KEY is not set.',
      optional: true,
    } as const;
    vi.mocked(fetchAiStatus).mockResolvedValueOnce({
      ...NO_DATABASE,
      checks: [...NO_DATABASE.checks, noKey],
    });
    const { client } = renderWithQuery(<AiGate need="runs">page body</AiGate>);
    await screen.findByText('Agents are not available yet');
    expect(screen.queryByText(noKey.detail)).not.toBeInTheDocument();

    // Nor in the notice above a page that was already shown.
    vi.mocked(fetchAiStatus).mockResolvedValueOnce(ALL_OK);
    await act(() => client.refetchQueries({ queryKey: ['ai', 'status'] }));
    await screen.findByText('page body');
    vi.mocked(fetchAiStatus).mockResolvedValueOnce({
      ...NO_RUNNER,
      checks: [...NO_RUNNER.checks, noKey],
    });
    await act(() => client.refetchQueries({ queryKey: ['ai', 'status'] }));
    await screen.findByText('No agent runner has checked in for 60 seconds.');
    expect(screen.queryByText(noKey.detail)).not.toBeInTheDocument();
  });

  it('has no axe violations when blocked', async () => {
    vi.mocked(fetchAiStatus).mockResolvedValue(NO_DATABASE);
    const { container } = renderWithQuery(<AiGate need="definitions">editor</AiGate>);
    await screen.findByText('Agents are not available yet');
    expect(await axe(container)).toHaveNoViolations();
  });
});
