import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'vitest-axe';
import { renderWithQuery } from '@/test/render-with-query';
import { decideApproval, listApprovals, type Approval } from '@/lib/agents-api';
import { ApprovalsList } from './approvals-list';

vi.mock('@/lib/agents-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agents-api')>()),
  listApprovals: vi.fn(),
  decideApproval: vi.fn(),
}));

const approval = (patch: Partial<Approval>): Approval => ({
  id: 'ap1',
  runId: 'r1',
  toolCallId: 'tc1',
  summary: 'Add a team node "Payments"',
  inputHash: 'h',
  status: 'pending',
  requestedAt: '2026-12-28T10:00:00.000Z',
  expiresAt: '2026-12-29T10:00:00.000Z',
  decidedBy: null,
  decidedAt: null,
  reason: null,
  agentId: 'a1',
  agentName: 'Triage',
  agentCreatedBy: 'ada@example.com',
  toolId: 'graph.create_node',
  service: 'graph',
  effect: 'write',
  input: {},
  ...patch,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(listApprovals).mockResolvedValue({ items: [approval({})], total: 1 });
  vi.mocked(decideApproval).mockResolvedValue({ approval: approval({ status: 'approved' }) });
});

describe('ApprovalsList', () => {
  it('lists what is waiting, newest first, with a link to each run', async () => {
    vi.mocked(listApprovals).mockResolvedValue({
      items: [
        approval({ id: 'ap2', runId: 'r2', summary: 'Newer call' }),
        approval({ id: 'ap1', runId: 'r1', summary: 'Older call' }),
      ],
      total: 2,
    });
    renderWithQuery(<ApprovalsList />);
    expect(await screen.findByText('Newer call')).toBeInTheDocument();
    const rows = screen.getAllByRole('row').slice(1);
    expect(rows[0]).toHaveTextContent('Newer call');
    expect(rows[1]).toHaveTextContent('Older call');
    expect(screen.getAllByRole('link', { name: 'Open run' })[0]).toHaveAttribute(
      'href',
      '/ai/runs/r2',
    );
    expect(screen.getAllByText('Triage')).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: 'Approve' })).toHaveLength(2);
    expect(listApprovals).toHaveBeenCalledWith({ status: 'pending', limit: 50, offset: 0 });
  });

  it('shows the service, effect and full input of a call before its Approve button', async () => {
    const input = {
      entityId: 'shipit://logical-service/default/payments',
      propertyKey: 'description',
      value: 'Handles card payments. '.repeat(30),
    };
    const summary = `${JSON.stringify(input).slice(0, 299)}…`;
    vi.mocked(listApprovals).mockResolvedValue({
      items: [
        approval({
          toolId: 'graph.set_property',
          service: 'graph',
          effect: 'write',
          input,
          summary,
        }),
      ],
      total: 1,
    });
    const { container } = renderWithQuery(<ApprovalsList />);
    await screen.findByText(summary);
    const row = screen.getAllByRole('row')[1];
    expect(row).toHaveTextContent('graph · write');

    await userEvent.click(within(row).getByText('Full input'));
    const full = within(row).getByText(
      (_, el) => el?.tagName === 'PRE' && el.textContent === JSON.stringify(input, null, 2),
    );
    expect(full).toBeVisible();
    const approve = within(row).getByRole('button', { name: 'Approve' });
    expect(full.compareDocumentPosition(approve) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(await axe(container)).toHaveNoViolations();
  });

  it('removes an approval from the list once decided', async () => {
    renderWithQuery(<ApprovalsList />);
    const approve = await screen.findByRole('button', { name: 'Approve' });
    // What the list answers once the decision is stored.
    vi.mocked(listApprovals).mockResolvedValue({ items: [], total: 0 });
    await userEvent.click(approve);
    expect(decideApproval).toHaveBeenCalledWith('ap1', 'approve');
    expect(await screen.findByText('Nothing is waiting for approval')).toBeInTheDocument();
    expect(screen.queryByText('Add a team node "Payments"')).not.toBeInTheDocument();
  });

  it('says when nothing is waiting', async () => {
    vi.mocked(listApprovals).mockResolvedValue({ items: [], total: 0 });
    renderWithQuery(<ApprovalsList />);
    expect(await screen.findByText('Nothing is waiting for approval')).toBeInTheDocument();
    expect(screen.getByText('Tool calls that need a person show here.')).toBeInTheDocument();
  });

  it('has no accessibility violations', async () => {
    const { container } = renderWithQuery(<ApprovalsList />);
    await screen.findByText('Add a team node "Payments"');
    expect(await axe(container)).toHaveNoViolations();
  });
});
