import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen } from '@testing-library/react';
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

  it('has no axe violations when blocked', async () => {
    vi.mocked(fetchAiStatus).mockResolvedValue(NO_DATABASE);
    const { container } = renderWithQuery(<AiGate need="definitions">editor</AiGate>);
    await screen.findByText('Agents are not available yet');
    expect(await axe(container)).toHaveNoViolations();
  });
});
