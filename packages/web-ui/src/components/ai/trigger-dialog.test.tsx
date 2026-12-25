import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithQuery } from '@/test/render-with-query';
import {
  AgentApiError,
  createTrigger,
  fetchAiStatus,
  listAgents,
  updateTrigger,
  type Agent,
  type AiStatus,
  type Trigger,
} from '@/lib/agents-api';
import { TriggerDialog } from './trigger-dialog';

vi.mock('@/lib/agents-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agents-api')>()),
  createTrigger: vi.fn(),
  fetchAiStatus: vi.fn(),
  listAgents: vi.fn(),
  updateTrigger: vi.fn(),
}));

vi.mock('@ship-it-ui/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ship-it-ui/ui')>();
  return {
    ...actual,
    Select: ({
      options,
      value,
      onValueChange,
      'aria-label': ariaLabel,
    }: {
      options: Array<{ value: string; label: string }>;
      value?: string;
      onValueChange?: (v: string) => void;
      'aria-label'?: string;
    }) => (
      <select
        aria-label={ariaLabel}
        value={value}
        onChange={(e) => onValueChange?.(e.target.value)}
      >
        <option value="">Choose…</option>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    ),
  };
});

const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
const AGENT = { id: 'a1', name: 'Triage', publishedVersion: 2 } as Agent;
const SCHEDULE = {
  id: 't1',
  targetId: 'a1',
  kind: 'schedule',
  config: { cron: '0 9 * * 1', timezone: 'Europe/Berlin' },
  inputTemplate: null,
  writePolicy: 'as_granted',
  enabled: true,
  revision: 3,
} as unknown as Trigger;

const status = (keyOk: boolean): AiStatus => ({
  available: true,
  definitionsAvailable: true,
  checks: [
    {
      name: 'key',
      ok: keyOk,
      detail: keyOk ? 'The platform key is set.' : 'The platform key is not set.',
      optional: true,
    },
  ],
});

function open(trigger: Trigger | null = null) {
  const onClose = vi.fn();
  const onSaved = vi.fn();
  renderWithQuery(
    <TriggerDialog agent={AGENT} trigger={trigger} open onClose={onClose} onSaved={onSaved} />,
  );
  return { onClose, onSaved };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(fetchAiStatus).mockResolvedValue(status(true));
  vi.mocked(listAgents).mockResolvedValue({
    items: [AGENT, { id: 'a2', name: 'Digest' }, { id: 'a3', name: 'Scribe' }] as Agent[],
    total: 3,
  });
});

describe('TriggerDialog', () => {
  it('creates a schedule trigger with the browser’s time zone by default', async () => {
    vi.mocked(createTrigger).mockResolvedValue(SCHEDULE);
    const { onSaved } = open();
    expect(screen.getByLabelText('Time zone')).toHaveValue(ZONE);
    expect(screen.getByText(/\{\{ schedule\.firedAt \}\}/)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Cron'), '0 9 * * 1');
    await userEvent.click(screen.getByRole('button', { name: 'Create trigger' }));
    expect(createTrigger).toHaveBeenCalledWith('a1', {
      kind: 'schedule',
      config: { cron: '0 9 * * 1', timezone: ZONE },
      inputTemplate: null,
      writePolicy: 'as_granted',
    });
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(SCHEDULE));
  });

  it('offers every other live agent as the one to follow', async () => {
    vi.mocked(createTrigger).mockResolvedValue(SCHEDULE);
    open();
    await userEvent.click(screen.getByRole('radio', { name: 'After another agent' }));
    await screen.findByRole('option', { name: 'Digest' });
    expect(listAgents).toHaveBeenCalledWith({ limit: 200 });
    expect(screen.getByRole('option', { name: 'Scribe' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Triage' })).not.toBeInTheDocument();
    expect(screen.getByText(/\{\{ run\.output \}\}/)).toBeInTheDocument();
    // Following a failure: the hint says where the failure is.
    expect(screen.getByText(/\{\{ run\.error\.message \}\}/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create trigger' })).toBeDisabled();

    await userEvent.selectOptions(screen.getByLabelText('Agent'), 'a2');
    await userEvent.selectOptions(screen.getByLabelText('When it'), 'fails');
    await userEvent.click(screen.getByRole('button', { name: 'Create trigger' }));
    expect(createTrigger).toHaveBeenCalledWith('a1', {
      kind: 'run_completed',
      config: { sourceId: 'a2', on: 'failed' },
      inputTemplate: null,
      writePolicy: 'as_granted',
    });
  });

  it('puts a server issue under the field it names', async () => {
    const message = 'cron is five fields: minute, hour, day of month, month, day of week.';
    vi.mocked(createTrigger).mockRejectedValue(
      new AgentApiError(message, {
        status: 400,
        code: 'VALIDATION_ERROR',
        issues: [{ path: 'config.cron', code: 'INVALID', message }],
      }),
    );
    open();
    await userEvent.type(screen.getByLabelText('Cron'), 'nope');
    await userEvent.click(screen.getByRole('button', { name: 'Create trigger' }));
    const cron = screen.getByLabelText('Cron');
    await waitFor(() => expect(cron).toHaveAccessibleDescription(message));
    expect(cron).toBeInvalid();
    expect(screen.getAllByText(message)).toHaveLength(1);

    await userEvent.type(cron, ' ');
    expect(screen.queryByText(message)).not.toBeInTheDocument();
  });

  it('cannot offer a webhook without the platform key, and says why', async () => {
    vi.mocked(fetchAiStatus).mockResolvedValue(status(false));
    open();
    expect(await screen.findByText('The platform key is not set.')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'From a webhook' })).toBeDisabled();
    expect(screen.getByRole('radio', { name: 'On a schedule' })).toBeEnabled();
  });

  it('asks first for a webhook’s writes unless told otherwise', async () => {
    vi.mocked(createTrigger).mockResolvedValue(SCHEDULE);
    open();
    await userEvent.click(screen.getByRole('radio', { name: 'From a webhook' }));
    expect(screen.getByLabelText('Writes')).toHaveValue('always_ask');
    expect(screen.getByText(/\{\{ body \}\}/)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Input'), 'New alert');
    await userEvent.click(screen.getByRole('button', { name: 'Create trigger' }));
    expect(createTrigger).toHaveBeenCalledWith('a1', {
      kind: 'webhook',
      config: {},
      inputTemplate: 'New alert',
      writePolicy: 'always_ask',
    });
  });

  it('does not let an edit change the kind', async () => {
    vi.mocked(updateTrigger).mockResolvedValue(SCHEDULE);
    open(SCHEDULE);
    for (const radio of screen.getAllByRole('radio')) expect(radio).toBeDisabled();
    expect(screen.getByRole('radio', { name: 'On a schedule' })).toBeChecked();
    expect(screen.getByLabelText('Time zone')).toHaveValue('Europe/Berlin');

    await userEvent.selectOptions(screen.getByLabelText('Writes'), 'always_ask');
    await userEvent.click(screen.getByRole('button', { name: 'Save trigger' }));
    expect(updateTrigger).toHaveBeenCalledWith('t1', 3, { writePolicy: 'always_ask' });
  });

  it('says when someone else changed the trigger being edited', async () => {
    vi.mocked(updateTrigger).mockRejectedValue(
      new AgentApiError('changed', { status: 409, code: 'VERSION_CONFLICT', serverRevision: 8 }),
    );
    const { onSaved } = open(SCHEDULE);
    await userEvent.type(screen.getByLabelText('Cron'), '{Backspace}2');
    await userEvent.click(screen.getByRole('button', { name: 'Save trigger' }));
    expect(updateTrigger).toHaveBeenCalledWith('t1', 3, {
      config: { cron: '0 9 * * 2', timezone: 'Europe/Berlin' },
    });
    expect(await screen.findByText(/changed by someone else/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save trigger' })).toBeDisabled();
    expect(onSaved).not.toHaveBeenCalled();
  });
});
