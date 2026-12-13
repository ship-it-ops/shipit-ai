import { describe, it, expect, vi } from 'vitest';
import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'vitest-axe';
import type { ModelInfo, ToolInfo } from '@/lib/agents-api';
import { AgentForm, newAgentValue, type AgentFormValue } from './agent-form';

// The Radix Select is unreliable in jsdom; a native select drives the same props.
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
      options: Array<string | { value: string; label: string }>;
      value?: string;
      onValueChange?: (v: string) => void;
      disabled?: boolean;
      'aria-label'?: string;
    }) => (
      <select
        aria-label={ariaLabel}
        value={value ?? ''}
        disabled={disabled}
        onChange={(e) => onValueChange?.(e.target.value)}
      >
        {options.map((o) => {
          const opt = typeof o === 'string' ? { value: o, label: o } : o;
          return (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          );
        })}
      </select>
    ),
  };
});

const MODELS: ModelInfo[] = [
  {
    key: 'gemini',
    label: 'Gemini 3.8 Flash',
    family: 'gemini',
    contextWindow: 1_000_000,
    tools: true,
  },
  {
    key: 'gemini-pro',
    label: 'Gemini 3.1 Pro',
    family: 'gemini',
    contextWindow: 1_000_000,
    tools: true,
  },
];
const TOOLS: ToolInfo[] = [
  {
    id: 'graph.find_owners',
    service: 'graph',
    effect: 'read',
    description: 'Who owns it.',
    source: 'builtin',
  },
];

function Harness(props: {
  initial: AgentFormValue;
  isNew?: boolean;
  readOnly?: boolean;
  issues?: Record<string, string>;
  onValue?: (v: AgentFormValue) => void;
}) {
  const [value, setValue] = useState(props.initial);
  return (
    <AgentForm
      value={value}
      onChange={(v) => {
        setValue(v);
        props.onValue?.(v);
      }}
      models={MODELS}
      tools={TOOLS}
      isNew={props.isNew ?? false}
      readOnly={props.readOnly ?? false}
      issues={props.issues ?? {}}
    />
  );
}

describe('AgentForm', () => {
  it('starts a new agent on the default model with standard limits', () => {
    const value = newAgentValue('gemini');
    expect(value.definition.model).toBe('gemini');
    expect(value.definition.limits).toEqual({
      maxSteps: 12,
      maxTokens: 200_000,
      timeoutSeconds: 300,
      dailyTokens: 2_000_000,
    });
  });

  it('fills the slug from the name until the slug is edited by hand', async () => {
    const onValue = vi.fn();
    render(<Harness initial={newAgentValue('gemini')} isNew onValue={onValue} />);
    await userEvent.type(screen.getByLabelText('Name'), 'Incident Triage!');
    expect(screen.getByLabelText('Slug')).toHaveValue('incident-triage');
    await userEvent.clear(screen.getByLabelText('Slug'));
    await userEvent.type(screen.getByLabelText('Slug'), 'triage');
    await userEvent.type(screen.getByLabelText('Name'), ' v2');
    expect(screen.getByLabelText('Slug')).toHaveValue('triage');
  });

  it('does not offer the slug once the agent exists', () => {
    render(<Harness initial={{ ...newAgentValue('gemini'), slug: 'triage', name: 'Triage' }} />);
    expect(screen.queryByLabelText('Slug')).not.toBeInTheDocument();
    expect(screen.getByText('triage')).toBeInTheDocument();
  });

  it('edits instructions, model, effort and limits', async () => {
    const onValue = vi.fn();
    render(<Harness initial={newAgentValue('gemini')} onValue={onValue} />);
    await userEvent.type(screen.getByLabelText('Instructions'), 'Be brief.');
    await userEvent.selectOptions(screen.getByLabelText('Model'), 'gemini-pro');
    await userEvent.selectOptions(screen.getByLabelText('Effort'), 'low');
    // Replace the whole value, as a person selecting it and typing does.
    const steps = screen.getByLabelText('Max steps');
    await userEvent.type(steps, '6', { initialSelectionStart: 0, initialSelectionEnd: 2 });
    const last = onValue.mock.calls.at(-1)![0] as AgentFormValue;
    expect(last.definition).toMatchObject({
      instructions: 'Be brief.',
      model: 'gemini-pro',
      effort: 'low',
      limits: { maxSteps: 6 },
    });
  });

  it('clears the effort back to the model default', async () => {
    const onValue = vi.fn();
    const initial = newAgentValue('gemini');
    initial.definition.effort = 'high';
    render(<Harness initial={initial} onValue={onValue} />);
    await userEvent.selectOptions(screen.getByLabelText('Effort'), 'default');
    expect((onValue.mock.calls.at(-1)![0] as AgentFormValue).definition.effort).toBeUndefined();
  });

  it('shows the server’s message next to the field it is about', () => {
    render(
      <Harness
        initial={newAgentValue('gemini')}
        issues={{
          'definition.instructions': 'instructions are required',
          'definition.limits.maxSteps': 'limits.maxSteps is 50; this instance allows at most 25.',
        }}
      />,
    );
    expect(screen.getByText('instructions are required')).toBeInTheDocument();
    expect(
      screen.getByText('limits.maxSteps is 50; this instance allows at most 25.'),
    ).toBeInTheDocument();
  });

  it('is read-only for someone who may not write agents', () => {
    render(<Harness initial={newAgentValue('gemini')} readOnly />);
    expect(screen.getByLabelText('Name')).toBeDisabled();
    expect(screen.getByLabelText('Instructions')).toBeDisabled();
    expect(screen.getByLabelText('Max steps')).toBeDisabled();
  });

  it('has no axe violations', async () => {
    const { container } = render(<Harness initial={newAgentValue('gemini')} isNew />);
    expect(await axe(container)).toHaveNoViolations();
  });
});
