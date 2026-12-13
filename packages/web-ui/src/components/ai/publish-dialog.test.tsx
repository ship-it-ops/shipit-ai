import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AgentDefinition, AgentVersion } from '@/lib/agents-api';
import { PublishDialog } from './publish-dialog';

const V1: AgentDefinition = {
  instructions: 'Answer questions.',
  model: 'gemini',
  limits: { maxSteps: 12, maxTokens: 200_000, timeoutSeconds: 300, dailyTokens: 2_000_000 },
  grants: { services: {}, tools: {} },
  output: { schema: null },
};
const PUBLISHED: AgentVersion = {
  agentId: 'a1',
  version: 1,
  definition: V1,
  note: '',
  createdBy: 'a@example.com',
  createdAt: '2026-10-01T00:00:00Z',
};

describe('PublishDialog', () => {
  it('shows what publishing changes against the published version', () => {
    render(
      <PublishDialog
        open
        onOpenChange={() => {}}
        published={PUBLISHED}
        draft={{ ...V1, model: 'gemini-pro' }}
        pending={false}
        onConfirm={() => {}}
      />,
    );
    expect(screen.getByText(/Compared with v1/)).toBeInTheDocument();
    const row = screen.getByRole('row', { name: /Model/ });
    expect(row).toHaveTextContent('gemini');
    expect(row).toHaveTextContent('gemini-pro');
  });

  // Long fields are shortened, but never so that the change itself is cut
  // off: an edit to the last paragraph of long instructions must show.
  it('shows the changed part of a long field, not just its start', () => {
    const intro = 'You answer questions about the catalog. '.repeat(20); // 800 characters
    render(
      <PublishDialog
        open
        onOpenChange={() => {}}
        published={{ ...PUBLISHED, definition: { ...V1, instructions: `${intro}Be brief.` } }}
        draft={{ ...V1, instructions: `${intro}Cite the tools you used.` }}
        pending={false}
        onConfirm={() => {}}
      />,
    );
    const row = screen.getByRole('row', { name: /Instructions/ });
    expect(row).toHaveTextContent('Be brief.');
    expect(row).toHaveTextContent('Cite the tools you used.');
  });

  it('publishes with the note given', async () => {
    const onConfirm = vi.fn();
    render(
      <PublishDialog
        open
        onOpenChange={() => {}}
        published={PUBLISHED}
        draft={{ ...V1, model: 'gemini-pro' }}
        pending={false}
        onConfirm={onConfirm}
      />,
    );
    await userEvent.type(screen.getByLabelText('Note (optional)'), 'Use the pro model');
    await userEvent.click(screen.getByRole('button', { name: 'Publish v2' }));
    expect(onConfirm).toHaveBeenCalledWith('Use the pro model');
  });

  it('has nothing to publish when the draft matches the published version', () => {
    render(
      <PublishDialog
        open
        onOpenChange={() => {}}
        published={PUBLISHED}
        draft={structuredClone(V1)}
        pending={false}
        onConfirm={() => {}}
      />,
    );
    expect(screen.getByText('The draft is the same as v1.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Publish v2' })).toBeDisabled();
  });

  it('describes a first publish', () => {
    render(
      <PublishDialog
        open
        onOpenChange={() => {}}
        published={null}
        draft={V1}
        pending={false}
        onConfirm={() => {}}
      />,
    );
    expect(screen.getByText(/First version/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Publish v1' })).toBeEnabled();
  });
});
