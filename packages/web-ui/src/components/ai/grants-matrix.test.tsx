import { describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'vitest-axe';
import type { AgentDefinition, ToolInfo } from '@/lib/agents-api';
import { GrantsMatrix } from './grants-matrix';

const TOOLS: ToolInfo[] = [
  {
    id: 'graph.find_owners',
    service: 'graph',
    effect: 'read',
    description: 'Who owns an entity.',
    source: 'builtin',
  },
  {
    id: 'graph.blast_radius',
    service: 'graph',
    effect: 'read',
    description: 'What depends on it.',
    source: 'builtin',
  },
  {
    id: 'github.comment',
    service: 'github',
    effect: 'write',
    description: 'Comment on a PR.',
    source: 'builtin',
  },
  {
    id: 'github.delete_branch',
    service: 'github',
    effect: 'delete',
    description: 'Delete a branch.',
    source: 'builtin',
  },
];

const NONE: AgentDefinition['grants'] = { services: {}, tools: {} };

function setup(grants: AgentDefinition['grants'] = NONE) {
  const onChange = vi.fn();
  render(<GrantsMatrix grants={grants} tools={TOOLS} onChange={onChange} />);
  return { onChange };
}

describe('GrantsMatrix', () => {
  it('has a row per service, with a control for each effect it has tools for', () => {
    setup({ services: { graph: { read: 'allow', write: 'off', delete: 'off' } }, tools: {} });
    expect(screen.getByRole('radiogroup', { name: 'graph read' })).toBeInTheDocument();
    expect(screen.queryByRole('radiogroup', { name: 'graph write' })).not.toBeInTheDocument();
    expect(screen.getByRole('radiogroup', { name: 'github write' })).toBeInTheDocument();
    expect(
      within(screen.getByRole('radiogroup', { name: 'graph read' })).getByRole('radio', {
        name: 'Allow',
      }),
    ).toBeChecked();
  });

  it('grants an effect on a service', async () => {
    const { onChange } = setup();
    await userEvent.click(
      within(screen.getByRole('radiogroup', { name: 'graph read' })).getByRole('radio', {
        name: 'Allow',
      }),
    );
    expect(onChange).toHaveBeenCalledWith({
      services: { graph: { read: 'allow', write: 'off', delete: 'off' } },
      tools: {},
    });
  });

  it('explains Ask now that approvals exist', () => {
    setup();
    expect(
      screen.getByText('Ask holds a call until an admin or the agent’s author approves it.'),
    ).toBeInTheDocument();
  });

  // Design decision 14: delete is never allowed without a person.
  it('offers only Off and Ask for delete', () => {
    setup();
    const del = screen.getByRole('radiogroup', { name: 'github delete' });
    expect(
      within(del)
        .getAllByRole('radio')
        .map((r) => r.getAttribute('aria-label') ?? r.textContent),
    ).toEqual(['Off', 'Ask']);
  });

  it('overrides one tool, and returns it to the service default', async () => {
    const { onChange } = setup({
      services: { graph: { read: 'allow', write: 'off', delete: 'off' } },
      tools: {},
    });
    await userEvent.click(screen.getByRole('button', { name: /graph.*2 tools/i }));
    expect(screen.getByText('Who owns an entity.')).toBeInTheDocument();
    const tool = screen.getByRole('radiogroup', { name: 'graph.blast_radius' });
    await userEvent.click(within(tool).getByRole('radio', { name: 'Off' }));
    expect(onChange).toHaveBeenLastCalledWith({
      services: { graph: { read: 'allow', write: 'off', delete: 'off' } },
      tools: { 'graph.blast_radius': 'off' },
    });
  });

  it('removes an override when Default is chosen', async () => {
    const { onChange } = setup({
      services: { graph: { read: 'allow', write: 'off', delete: 'off' } },
      tools: { 'graph.blast_radius': 'off' },
    });
    await userEvent.click(screen.getByRole('button', { name: /graph.*2 tools/i }));
    const tool = screen.getByRole('radiogroup', { name: 'graph.blast_radius' });
    await userEvent.click(within(tool).getByRole('radio', { name: 'Default' }));
    expect(onChange).toHaveBeenLastCalledWith({
      services: { graph: { read: 'allow', write: 'off', delete: 'off' } },
      tools: {},
    });
  });

  it('says what a tool will do once its service default applies', async () => {
    setup({ services: { graph: { read: 'allow', write: 'off', delete: 'off' } }, tools: {} });
    await userEvent.click(screen.getByRole('button', { name: /graph.*2 tools/i }));
    expect(screen.getAllByText('Allowed (service default)')).toHaveLength(2);
  });

  it('has no axe violations', async () => {
    const { container } = render(<GrantsMatrix grants={NONE} tools={TOOLS} onChange={() => {}} />);
    await userEvent.click(screen.getByRole('button', { name: /graph.*2 tools/i }));
    expect(await axe(container)).toHaveNoViolations();
  });
});
