import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'vitest-axe';
import { renderWithQuery } from '@/test/render-with-query';
import {
  AgentApiError,
  createTrigger,
  deleteTrigger,
  fetchAiStatus,
  listAgents,
  listTriggers,
  rotateTriggerSecret,
  updateTrigger,
  webhookUrl,
  type Agent,
  type Trigger,
} from '@/lib/agents-api';
import { AgentTriggers } from './agent-triggers';

vi.mock('@/lib/agents-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agents-api')>()),
  createTrigger: vi.fn(),
  deleteTrigger: vi.fn(),
  fetchAiStatus: vi.fn(),
  listAgents: vi.fn(),
  listTriggers: vi.fn(),
  rotateTriggerSecret: vi.fn(),
  updateTrigger: vi.fn(),
}));

const AGENT = { id: 'a1', name: 'Triage', publishedVersion: 2 } as Agent;

const SCHEDULE: Trigger = {
  id: 't1',
  targetId: 'a1',
  kind: 'schedule',
  config: { cron: '0 9 * * 1', timezone: 'Europe/Berlin' },
  inputTemplate: null,
  writePolicy: 'as_granted',
  enabled: true,
  hasSecret: false,
  revision: 3,
  webhookPath: null,
  lastFiring: null,
  createdBy: 'a@example.com',
  updatedBy: 'a@example.com',
  createdAt: '2026-10-01T00:00:00Z',
  updatedAt: '2026-10-01T00:00:00Z',
};
const WEBHOOK: Trigger = {
  ...SCHEDULE,
  id: 't2',
  kind: 'webhook',
  config: {},
  writePolicy: 'always_ask',
  hasSecret: true,
  webhookPath: '/api/triggers/t2/webhook',
};
const AFTER: Trigger = {
  ...SCHEDULE,
  id: 't3',
  kind: 'run_completed',
  config: { sourceKind: 'agent', sourceId: 'a2', on: 'any' },
};

const STARTED = {
  triggerId: 't1',
  dedupeKey: 'k1',
  runId: 'r9',
  outcome: 'started' as const,
  detail: '',
  firedAt: '2026-10-05T09:00:00Z',
};
const DROPPED = {
  ...STARTED,
  triggerId: 't2',
  runId: null,
  outcome: 'rate_limited' as const,
  detail: 'More than 60 runs in the last hour.',
};

const withItems = (...items: Trigger[]) => vi.mocked(listTriggers).mockResolvedValue({ items });

const rowFor = async (text: string | RegExp) =>
  (await screen.findByText(text)).closest('tr') as HTMLElement;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(fetchAiStatus).mockResolvedValue({
    available: true,
    definitionsAvailable: true,
    checks: [{ name: 'key', ok: true, detail: 'The platform key is set.', optional: true }],
  });
  vi.mocked(listAgents).mockResolvedValue({
    items: [AGENT, { id: 'a2', name: 'Digest' } as Agent],
    total: 2,
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('AgentTriggers', () => {
  it('lists each trigger with when it starts and when it last fired', async () => {
    withItems({ ...SCHEDULE, lastFiring: STARTED }, WEBHOOK, AFTER, {
      ...AFTER,
      id: 't4',
      config: { sourceKind: 'agent', sourceId: 'gone', on: 'failed' },
    });
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...window.navigator, clipboard: { writeText } });
    renderWithQuery(<AgentTriggers agent={AGENT} />);

    const schedule = await rowFor('Every schedule: 0 9 * * 1 (Europe/Berlin)');
    expect(schedule).toHaveTextContent('As granted');
    expect(schedule).toHaveTextContent(new Date(STARTED.firedAt).toLocaleString());
    expect(listTriggers).toHaveBeenCalledWith('a1');
    expect(listAgents).toHaveBeenCalledWith({ limit: 200 });

    const webhook = await rowFor('A webhook is delivered');
    expect(webhook).toHaveTextContent('Always ask first');
    expect(webhook).toHaveTextContent('Never');
    expect(webhook).toHaveTextContent(webhookUrl(WEBHOOK)!);
    await user.click(within(webhook).getByRole('button', { name: 'Copy webhook URL' }));
    expect(writeText).toHaveBeenCalledWith(webhookUrl(WEBHOOK));

    expect(await screen.findByText('Digest finishes')).toBeInTheDocument();
    expect(screen.getByText('gone fails')).toBeInTheDocument();
  });

  it('links a started firing to its run and shows why a firing was dropped', async () => {
    withItems({ ...SCHEDULE, lastFiring: STARTED }, { ...WEBHOOK, lastFiring: DROPPED });
    renderWithQuery(<AgentTriggers agent={AGENT} />);
    expect(await screen.findByRole('link', { name: 'Started' })).toHaveAttribute(
      'href',
      '/ai/runs/r9',
    );
    const webhook = await rowFor('A webhook is delivered');
    expect(webhook).toHaveTextContent('Rate limited');
    expect(webhook).toHaveTextContent('More than 60 runs in the last hour.');
    expect(within(webhook).queryByRole('link')).not.toBeInTheDocument();
  });

  it('says what triggers are for when there are none', async () => {
    withItems();
    renderWithQuery(<AgentTriggers agent={AGENT} />);
    expect(await screen.findByText('No triggers yet')).toBeInTheDocument();
    expect(
      screen.getByText(
        'Start this agent on a schedule, from a webhook, or when another agent finishes.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Triggers run the published version/)).not.toBeInTheDocument();
  });

  it('warns that an unpublished agent cannot be started by a trigger', async () => {
    withItems(SCHEDULE);
    renderWithQuery(<AgentTriggers agent={{ ...AGENT, publishedVersion: null }} />);
    expect(
      await screen.findByText(
        'Triggers run the published version. Publish the draft before a trigger can start a run.',
      ),
    ).toBeInTheDocument();
  });

  it('turns a trigger off with its switch', async () => {
    withItems(SCHEDULE);
    vi.mocked(updateTrigger).mockResolvedValue({ ...SCHEDULE, enabled: false, revision: 4 });
    renderWithQuery(<AgentTriggers agent={AGENT} />);
    const toggle = await screen.findByRole('switch');
    expect(toggle).toBeChecked();
    withItems({ ...SCHEDULE, enabled: false, revision: 4 });
    await userEvent.click(toggle);
    expect(updateTrigger).toHaveBeenCalledWith('t1', 3, { enabled: false });
    await waitFor(() => expect(screen.getByRole('switch')).not.toBeChecked());
  });

  it('names each row’s buttons after its trigger', async () => {
    withItems(SCHEDULE, WEBHOOK);
    renderWithQuery(<AgentTriggers agent={AGENT} />);
    const schedule = 'Every schedule: 0 9 * * 1 (Europe/Berlin)';
    const webhook = 'A webhook is delivered';
    for (const name of [
      `Edit: ${schedule}`,
      `Delete: ${schedule}`,
      `Edit: ${webhook}`,
      `Replace secret: ${webhook}`,
      `Delete: ${webhook}`,
    ]) {
      expect(await screen.findByRole('button', { name })).toBeInTheDocument();
    }
  });

  it('asks before deleting', async () => {
    withItems(SCHEDULE);
    vi.mocked(deleteTrigger).mockResolvedValue(undefined);
    renderWithQuery(<AgentTriggers agent={AGENT} />);
    await userEvent.click(
      await screen.findByRole('button', {
        name: 'Delete: Every schedule: 0 9 * * 1 (Europe/Berlin)',
      }),
    );
    let dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('Every schedule: 0 9 * * 1 (Europe/Berlin)');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(deleteTrigger).not.toHaveBeenCalled();

    await userEvent.click(
      screen.getByRole('button', { name: 'Delete: Every schedule: 0 9 * * 1 (Europe/Berlin)' }),
    );
    dialog = screen.getByRole('dialog');
    withItems();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    expect(deleteTrigger).toHaveBeenCalledWith('t1', 3);
    expect(await screen.findByText('No triggers yet')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('shows a new webhook’s secret once, with its URL', async () => {
    withItems();
    vi.mocked(createTrigger).mockResolvedValue({ ...WEBHOOK, secret: 'shh-new' });
    const { client } = renderWithQuery(<AgentTriggers agent={AGENT} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Add trigger' }));
    await userEvent.click(screen.getByRole('radio', { name: 'From a webhook' }));
    withItems(WEBHOOK);
    await userEvent.click(screen.getByRole('button', { name: 'Create trigger' }));

    const panel = await screen.findByRole('dialog', { name: 'Webhook secret' });
    expect(panel).toHaveTextContent('shh-new');
    expect(panel).toHaveTextContent(webhookUrl(WEBHOOK)!);
    expect(panel).toHaveTextContent('Copy this secret now. It is not shown again.');
    expect(panel).toHaveTextContent(
      'X-ShipIt-Signature: sha256=<hex HMAC-SHA256 of the raw body, keyed with this secret>',
    );
    expect(panel).toHaveTextContent('X-ShipIt-Delivery: <a unique id per delivery, optional>');

    await userEvent.keyboard('{Escape}');
    expect(screen.getByText('shh-new')).toBeInTheDocument();
    await userEvent.click(within(panel).getByRole('button', { name: 'Done' }));
    expect(screen.queryByText('shh-new')).not.toBeInTheDocument();
    expect(await screen.findByText('A webhook is delivered')).toBeInTheDocument();
    const cached = client
      .getQueryCache()
      .getAll()
      .map((q) => q.state.data);
    expect(JSON.stringify(cached)).not.toContain('shh-new');
    expect(client.getMutationCache().getAll()).toHaveLength(0);
  });

  it('asks before replacing a webhook secret', async () => {
    withItems(WEBHOOK);
    vi.mocked(rotateTriggerSecret).mockResolvedValue({ ...WEBHOOK, secret: 'shh-2', revision: 4 });
    renderWithQuery(<AgentTriggers agent={AGENT} />);
    await userEvent.click(
      await screen.findByRole('button', { name: 'Replace secret: A webhook is delivered' }),
    );
    let dialog = screen.getByRole('dialog', { name: "Replace this webhook's secret?" });
    expect(dialog).toHaveTextContent(
      'Senders using the current secret are refused from the moment you replace it, until they switch to the new one.',
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(rotateTriggerSecret).not.toHaveBeenCalled();

    await userEvent.click(
      screen.getByRole('button', { name: 'Replace secret: A webhook is delivered' }),
    );
    dialog = screen.getByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Replace secret' }));
    expect(rotateTriggerSecret).toHaveBeenCalledWith('t2', 3);
    expect(await screen.findByRole('dialog', { name: 'Webhook secret' })).toHaveTextContent(
      'shh-2',
    );
  });

  it('keeps a new secret on screen when the list cannot be read again', async () => {
    withItems(WEBHOOK);
    vi.mocked(rotateTriggerSecret).mockResolvedValue({ ...WEBHOOK, secret: 'shh-2', revision: 4 });
    const { client } = renderWithQuery(<AgentTriggers agent={AGENT} />);
    const replace = await screen.findByRole('button', {
      name: 'Replace secret: A webhook is delivered',
    });
    vi.mocked(listTriggers).mockRejectedValue(new Error('The API is away.'));
    await userEvent.click(replace);
    await userEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Replace secret' }),
    );
    expect(await screen.findByText('The API is away.')).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Webhook secret' })).toHaveTextContent('shh-2');
    // The answer's revision is cached for the next change; its secret is not.
    const cached = client.getQueryData<{ items: Trigger[] }>(['triggers', 'list', 'a1']);
    expect(cached?.items[0]?.revision).toBe(4);
    expect(JSON.stringify(cached)).not.toContain('shh-2');
  });

  it('copies the new secret and its URL from the panel', async () => {
    withItems(WEBHOOK);
    vi.mocked(rotateTriggerSecret).mockResolvedValue({ ...WEBHOOK, secret: 'shh-2', revision: 4 });
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...window.navigator, clipboard: { writeText } });
    renderWithQuery(<AgentTriggers agent={AGENT} />);
    await user.click(
      await screen.findByRole('button', { name: 'Replace secret: A webhook is delivered' }),
    );
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Replace secret' }),
    );
    const panel = await screen.findByRole('dialog', { name: 'Webhook secret' });

    const copyUrl = within(panel).getByRole('button', { name: 'Copy webhook URL' });
    await user.click(copyUrl);
    expect(writeText).toHaveBeenLastCalledWith(webhookUrl(WEBHOOK));
    expect(copyUrl).toHaveTextContent('Copied');
    const copySecret = within(panel).getByRole('button', { name: 'Copy webhook secret' });
    await user.click(copySecret);
    expect(writeText).toHaveBeenLastCalledWith('shh-2');
    expect(copySecret).toHaveTextContent('Copied');

    // The button's name stays fixed, so the outcome is announced beside it.
    const announced = () =>
      within(panel)
        .getAllByRole('status')
        .map((s) => s.textContent);
    expect(announced()).toEqual(['Copied.', 'Copied.']);

    // A refused clipboard says so instead of rejecting unhandled.
    writeText.mockRejectedValueOnce(new DOMException('Denied', 'NotAllowedError'));
    await user.click(copySecret);
    expect(copySecret).toHaveTextContent('Copy failed. Select the text and copy it.');
    expect(copySecret).not.toHaveTextContent('Copied');
    expect(announced()).toEqual(['Copied.', 'Copy failed. Select the text and copy it.']);
  });

  it('uses the new revision for the next change right after a save', async () => {
    withItems(SCHEDULE);
    vi.mocked(updateTrigger).mockResolvedValueOnce({ ...SCHEDULE, enabled: false, revision: 4 });
    renderWithQuery(<AgentTriggers agent={AGENT} />);
    const toggle = await screen.findByRole('switch');
    // The list is not read again in between: only the answer can carry the new revision.
    vi.mocked(listTriggers).mockRejectedValue(new Error('The API is away.'));
    await userEvent.click(toggle);
    expect(updateTrigger).toHaveBeenLastCalledWith('t1', 3, { enabled: false });
    expect(await screen.findByText('The API is away.')).toBeInTheDocument();

    vi.mocked(updateTrigger).mockResolvedValueOnce({
      ...SCHEDULE,
      enabled: false,
      inputTemplate: 'Weekly digest',
      revision: 5,
    });
    const edit = screen.getByRole('button', {
      name: 'Edit: Every schedule: 0 9 * * 1 (Europe/Berlin)',
    });
    await waitFor(() => expect(edit).toBeEnabled());
    await userEvent.click(edit);
    const dialog = screen.getByRole('dialog');
    await userEvent.type(within(dialog).getByRole('textbox', { name: 'Input' }), 'Weekly digest');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save trigger' }));
    await waitFor(() => expect(updateTrigger).toHaveBeenCalledTimes(2));
    expect(updateTrigger).toHaveBeenLastCalledWith('t1', 4, { inputTemplate: 'Weekly digest' });
  });

  it('reloads when someone else changed the trigger', async () => {
    withItems(SCHEDULE);
    vi.mocked(updateTrigger).mockRejectedValue(
      new AgentApiError('changed', { status: 409, code: 'VERSION_CONFLICT', serverRevision: 8 }),
    );
    renderWithQuery(<AgentTriggers agent={AGENT} />);
    const toggle = await screen.findByRole('switch');
    withItems({ ...SCHEDULE, writePolicy: 'always_ask', revision: 8 });
    await userEvent.click(toggle);
    expect(await screen.findByText(/changed by someone else/)).toBeInTheDocument();
    expect(await screen.findByText('Always ask first')).toBeInTheDocument();
    expect(listTriggers).toHaveBeenCalledTimes(2);
  });

  it('has no accessibility violations', async () => {
    withItems({ ...SCHEDULE, lastFiring: STARTED }, { ...WEBHOOK, lastFiring: DROPPED }, AFTER);
    const { container } = renderWithQuery(
      <AgentTriggers agent={{ ...AGENT, publishedVersion: null }} />,
    );
    await screen.findByText('Digest finishes');
    expect(await axe(container)).toHaveNoViolations();
  });
});
