import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'vitest-axe';
import { renderWithQuery } from '@/test/render-with-query';
import { listAgents, listRuns, type Agent, type Run } from '@/lib/agents-api';
import { RunsList } from './runs-list';

vi.mock('@/lib/agents-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agents-api')>()),
  listAgents: vi.fn(),
  listRuns: vi.fn(),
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

const run = (patch: Partial<Run>): Run =>
  ({
    id: 'r1',
    agentId: 'a1',
    triggerKind: 'manual',
    triggeredBy: 'ada@example.com',
    status: 'succeeded',
    inputTokens: 1200,
    outputTokens: 300,
    createdAt: '2026-10-04T10:00:00.000Z',
    startedAt: '2026-10-04T10:00:00.000Z',
    finishedAt: '2026-10-04T10:00:42.000Z',
    ...patch,
  }) as Run;

const page = (items: Run[], total = items.length) => ({ items, total });

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(listRuns).mockResolvedValue(page([run({})]));
  vi.mocked(listAgents).mockResolvedValue({
    items: [{ id: 'a1', name: 'Triage' } as Agent],
    total: 1,
  });
});

describe('RunsList', () => {
  it('lists runs of every agent with what started each', async () => {
    vi.mocked(listRuns).mockResolvedValue(
      page([
        run({ id: 'r1', triggerKind: 'schedule', triggeredBy: 'trigger:t1' }),
        run({ id: 'r2', triggerKind: 'webhook', triggeredBy: 'trigger:t2' }),
        run({ id: 'r3', triggerKind: 'run_completed', triggeredBy: 'trigger:t3' }),
        run({ id: 'r4' }),
        run({ id: 'r5', triggerKind: 'api', triggeredBy: 'bo@example.com' }),
      ]),
    );
    renderWithQuery(<RunsList />);
    expect(await screen.findByText('Schedule')).toBeInTheDocument();
    expect(screen.getByText('Webhook')).toBeInTheDocument();
    expect(screen.getByText('After another run')).toBeInTheDocument();
    expect(screen.getByText('Run by hand')).toBeInTheDocument();
    expect(screen.getByText('API')).toBeInTheDocument();
    expect(screen.getByText('ada@example.com')).toBeInTheDocument();
    expect(screen.getByText('bo@example.com')).toBeInTheDocument();
    expect(screen.queryByText(/trigger:/)).not.toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'Open' })[0]).toHaveAttribute('href', '/ai/runs/r1');
    expect(listRuns).toHaveBeenCalledWith({ status: undefined, limit: 50, offset: 0 });
  });

  it('names the agent and links to it', async () => {
    vi.mocked(listRuns).mockResolvedValue(page([run({}), run({ id: 'r2', agentId: 'gone' })]));
    renderWithQuery(<RunsList />);
    expect(await screen.findByRole('link', { name: 'Triage' })).toHaveAttribute(
      'href',
      '/ai/agents/a1',
    );
    expect(screen.getByRole('link', { name: 'gone' })).toHaveAttribute('href', '/ai/agents/gone');
    expect(listAgents).toHaveBeenCalledWith({ includeArchived: true, limit: 200 });
  });

  it('says how long each finished run took', async () => {
    const took = (id: string, finishedAt: string | null) => run({ id, finishedAt });
    vi.mocked(listRuns).mockResolvedValue(
      page([
        took('r1', '2026-10-04T10:00:42.000Z'),
        took('r2', '2026-10-04T10:03:05.000Z'),
        took('r3', '2026-10-04T12:05:00.000Z'),
        took('r4', null),
      ]),
    );
    renderWithQuery(<RunsList />);
    expect(await screen.findByText('42 s')).toBeInTheDocument();
    expect(screen.getByText('3 min 5 s')).toBeInTheDocument();
    expect(screen.getByText('2 h 5 min')).toBeInTheDocument();
    expect(within(screen.getAllByRole('row')[4]!).getByText('—')).toBeInTheDocument();
  });

  it('filters by status', async () => {
    vi.mocked(listRuns).mockResolvedValue(page([run({})], 120));
    renderWithQuery(<RunsList />);
    await userEvent.click(await screen.findByRole('button', { name: 'Next' }));
    await screen.findByText('51–100 of 120');
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Status' }), 'failed');
    expect(await screen.findByText('1–50 of 120')).toBeInTheDocument();
    expect(listRuns).toHaveBeenLastCalledWith({ status: 'failed', limit: 50, offset: 0 });
  });

  it('pages through the runs', async () => {
    vi.mocked(listRuns).mockResolvedValue(page([run({})], 120));
    renderWithQuery(<RunsList />);
    expect(await screen.findByText('1–50 of 120')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(await screen.findByText('51–100 of 120')).toBeInTheDocument();
    expect(listRuns).toHaveBeenLastCalledWith({ status: undefined, limit: 50, offset: 50 });
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(await screen.findByText('101–120 of 120')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
  });

  // Runs leave a status filter as they finish, so a later page can empty out.
  it('goes back to the last page that has runs', async () => {
    vi.mocked(listRuns).mockImplementation(async ({ offset } = {}) =>
      offset ? page([], 3) : page([run({})], 60),
    );
    renderWithQuery(<RunsList />);
    await userEvent.click(await screen.findByRole('button', { name: 'Next' }));
    expect(await screen.findByText('1–50 of 60')).toBeInTheDocument();
  });

  // A page seen earlier comes back from the cache while it is fetched again;
  // its old total must not send the list back to page 1.
  it('does not step back on the stale total of a cached page', async () => {
    let release: (value: { items: Run[]; total: number }) => void = () => {};
    vi.mocked(listRuns).mockImplementation(async ({ offset } = {}) =>
      offset
        ? new Promise((resolve) => {
            release = resolve;
          })
        : page([run({})], 120),
    );
    const { client } = renderWithQuery(<RunsList />);
    expect(await screen.findByText('1–50 of 120')).toBeInTheDocument();
    client.setQueryData(['runs', 'list', { limit: 50, offset: 50 }], page([], 30));

    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await act(async () => release(page([run({ id: 'r51' })], 120)));

    expect(await screen.findByText('51–100 of 120')).toBeInTheDocument();
    expect(listRuns).not.toHaveBeenLastCalledWith(expect.objectContaining({ offset: 0 }));
  });

  it('says so when there are no runs', async () => {
    vi.mocked(listRuns).mockResolvedValue(page([]));
    renderWithQuery(<RunsList />);
    expect(await screen.findByText('No runs yet')).toBeInTheDocument();
    expect(
      screen.getByText('Runs of every agent show here, whatever started them.'),
    ).toBeInTheDocument();
    expect(screen.queryByText('0 of 0')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Next' })).not.toBeInTheDocument();
  });

  it('says when no run has the chosen status', async () => {
    vi.mocked(listRuns).mockImplementation(async ({ status } = {}) =>
      page(status ? [] : [run({})]),
    );
    renderWithQuery(<RunsList />);
    await screen.findByRole('link', { name: 'Triage' });
    // One wording for every status, so none reads awkwardly ("No waiting for a reply runs").
    for (const status of ['failed', 'waiting_input']) {
      await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Status' }), status);
      expect(await screen.findByText('No runs with this status')).toBeInTheDocument();
      expect(screen.getByText('Choose All to see every run.')).toBeInTheDocument();
      expect(screen.queryByText('No runs yet')).not.toBeInTheDocument();
    }
  });

  it('keeps the rows on screen while the next page loads', async () => {
    let arrive = (_: ReturnType<typeof page>) => {};
    vi.mocked(listRuns)
      .mockResolvedValueOnce(page([run({})], 120))
      .mockImplementationOnce(() => new Promise((resolve) => (arrive = resolve)));
    renderWithQuery(<RunsList />);
    await userEvent.click(await screen.findByRole('button', { name: 'Next' }));
    expect(screen.getByRole('link', { name: 'Open' })).toHaveAttribute('href', '/ai/runs/r1');
    expect(screen.getByText('1–50 of 120')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled();
    expect(screen.getByRole('combobox', { name: 'Status' })).toBeDisabled();

    await act(async () => arrive(page([run({ id: 'r51' })], 120)));
    expect(await screen.findByText('51–100 of 120')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open' })).toHaveAttribute('href', '/ai/runs/r51');
    expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();
  });

  it('has no accessibility violations', async () => {
    const { container } = renderWithQuery(<RunsList />);
    await screen.findByRole('link', { name: 'Triage' });
    expect(await axe(container)).toHaveNoViolations();
  });
});
