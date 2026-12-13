'use client';

import Link from 'next/link';
import {
  Badge,
  Banner,
  DataTable,
  EmptyState,
  Spinner,
  StatusDot,
  buttonStyles,
} from '@ship-it-ui/ui';
import { IconGlyph } from '@ship-it-ui/icons';
import type { Agent } from '@/lib/agents-api';
import { hasCapability, useCurrentUser } from '@/lib/current-user';
import { useAgents } from '@/lib/hooks/use-agents';

const COLUMNS = [
  {
    key: 'name',
    header: 'Agent',
    accessor: (a: Agent) => a.name.toLowerCase(),
    cell: (a: Agent) => (
      <div className="flex flex-col">
        <span className="flex items-center gap-2">
          <Link href={`/ai/agents/${a.id}`} className="text-text font-medium hover:underline">
            {a.name}
          </Link>
          {a.builtin && (
            <Badge variant="accent" size="sm">
              Built-in
            </Badge>
          )}
        </span>
        {a.description && <span className="text-text-muted text-[12px]">{a.description}</span>}
      </div>
    ),
  },
  {
    key: 'model',
    header: 'Model',
    accessor: (a: Agent) => a.draftDefinition.model,
    cell: (a: Agent) => <span className="font-mono text-[12px]">{a.draftDefinition.model}</span>,
  },
  {
    key: 'published',
    header: 'Published',
    accessor: (a: Agent) => a.publishedVersion ?? 0,
    cell: (a: Agent) =>
      a.publishedVersion === null ? (
        <span className="text-text-muted">Not published</span>
      ) : (
        <span className="font-mono">v{a.publishedVersion}</span>
      ),
  },
  {
    key: 'state',
    header: 'State',
    cell: (a: Agent) => (
      <StatusDot state={a.enabled ? 'ok' : 'off'} label={a.enabled ? 'On' : 'Off'} />
    ),
  },
  {
    key: 'updated',
    header: 'Updated',
    accessor: (a: Agent) => a.updatedAt,
    cell: (a: Agent) => (
      <span className="text-text-muted">{new Date(a.updatedAt).toLocaleDateString()}</span>
    ),
  },
];

export function AgentsList() {
  const user = useCurrentUser();
  const agents = useAgents();
  const canWrite = hasCapability(user, 'agents:write');

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6 p-6">
      <header className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-text text-[22px] font-semibold tracking-tight">Agents</h1>
          <p className="text-text-muted mt-1 text-[13px]">
            Each agent has instructions, a model, limits and the tools it may use. Runs use the
            published version; edits stay a draft until you publish.
          </p>
        </div>
        {canWrite && (
          <Link href="/ai/agents/new" className={buttonStyles({ variant: 'primary', size: 'sm' })}>
            New agent
          </Link>
        )}
      </header>

      {agents.isPending && <Spinner label="Loading agents" />}
      {agents.isError && (
        <Banner tone="err" icon={<IconGlyph name="warn" />}>
          {agents.error.message}
        </Banner>
      )}
      {agents.data && (
        <DataTable
          data={agents.data.items}
          columns={COLUMNS}
          rowKey={(a) => a.id}
          defaultSort={{ key: 'name', direction: 'asc' }}
          caption="Agents"
          emptyState={
            <EmptyState
              icon={<IconGlyph name="bot" />}
              title="No agents yet"
              description={
                canWrite
                  ? 'Create one to give it instructions, a model and tools.'
                  : 'Someone who can write agents can create the first one.'
              }
            />
          }
        />
      )}
    </div>
  );
}
