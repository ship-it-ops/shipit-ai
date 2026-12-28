import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'vitest-axe';
import { renderWithQuery } from '@/test/render-with-query';
import { AgentApiError, decideApproval } from '@/lib/agents-api';
import { ApprovalActions } from './approval-actions';

vi.mock('@/lib/agents-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agents-api')>()),
  decideApproval: vi.fn(),
}));

const onDecided = vi.fn();
const setup = () => renderWithQuery(<ApprovalActions approvalId="ap1" onDecided={onDecided} />);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(decideApproval).mockResolvedValue({ approval: {} as never });
});

describe('ApprovalActions', () => {
  it('approves a pending call from its card', async () => {
    setup();
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(decideApproval).toHaveBeenCalledWith('ap1', 'approve');
    await vi.waitFor(() => expect(onDecided).toHaveBeenCalled());
  });

  it('denies with a reason', async () => {
    setup();
    await userEvent.click(screen.getByRole('button', { name: 'Deny' }));
    const reason = screen.getByLabelText('Reason (optional)');
    expect(reason).toHaveAttribute('maxlength', '500');
    await userEvent.type(reason, 'Wrong service');
    await userEvent.click(screen.getByRole('button', { name: 'Deny' }));
    expect(decideApproval).toHaveBeenCalledWith('ap1', 'deny', 'Wrong service');
    await vi.waitFor(() => expect(onDecided).toHaveBeenCalled());
  });

  it('denies without a reason, and can be cancelled', async () => {
    setup();
    await userEvent.click(screen.getByRole('button', { name: 'Deny' }));
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByLabelText('Reason (optional)')).not.toBeInTheDocument();
    expect(decideApproval).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Deny' }));
    await userEvent.click(screen.getByRole('button', { name: 'Deny' }));
    expect(decideApproval).toHaveBeenCalledWith('ap1', 'deny', undefined);
  });

  it('keeps the buttons off after a decision is stored', async () => {
    setup();
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await vi.waitFor(() => expect(onDecided).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeDisabled();
  });

  it('says when someone else already decided', async () => {
    vi.mocked(decideApproval).mockRejectedValue(
      new AgentApiError('not pending', { status: 409, code: 'APPROVAL_NOT_PENDING' }),
    );
    setup();
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(await screen.findByText('Someone already decided this, or it expired.')).toBeVisible();
    expect(onDecided).toHaveBeenCalled(); // refresh to the stored state
  });

  it('shows another failure and does not refresh', async () => {
    vi.mocked(decideApproval).mockRejectedValue(
      new AgentApiError('You cannot decide this.', { status: 403, code: 'FORBIDDEN' }),
    );
    setup();
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(await screen.findByText('You cannot decide this.')).toBeVisible();
    expect(onDecided).not.toHaveBeenCalled();
  });

  it('has no accessibility violations', async () => {
    const { container } = setup();
    expect(await axe(container)).toHaveNoViolations();
    await userEvent.click(screen.getByRole('button', { name: 'Deny' }));
    expect(await axe(container)).toHaveNoViolations();
  });
});
