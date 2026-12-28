import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'vitest-axe';
import { renderWithQuery } from '@/test/render-with-query';
import { listAgents, listApprovals, listRuns } from '@/lib/agents-api';
import { ActivityView } from './activity-view';

vi.mock('@/lib/agents-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agents-api')>()),
  listAgents: vi.fn(),
  listRuns: vi.fn(),
  listApprovals: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(listAgents).mockResolvedValue({ items: [], total: 0 });
  vi.mocked(listRuns).mockResolvedValue({ items: [], total: 0 });
  vi.mocked(listApprovals).mockResolvedValue({ items: [], total: 0 });
});

describe('ActivityView', () => {
  it('shows Runs and Approvals tabs, with the pending count', async () => {
    vi.mocked(listApprovals).mockResolvedValue({ items: [], total: 3 });
    renderWithQuery(<ActivityView />);
    expect(screen.getByRole('heading', { name: 'Activity' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Runs' })).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByRole('tab', { name: 'Approvals (3)' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: 'Approvals (3)' }));
    expect(await screen.findByText('Nothing is waiting for approval')).toBeInTheDocument();
  });

  it('leaves the count off when nothing is pending', async () => {
    renderWithQuery(<ActivityView />);
    expect(await screen.findByRole('tab', { name: 'Approvals' })).toBeInTheDocument();
  });

  it('has no accessibility violations', async () => {
    const { container } = renderWithQuery(<ActivityView />);
    await screen.findByText('No runs yet');
    expect(await axe(container)).toHaveNoViolations();
  });
});
