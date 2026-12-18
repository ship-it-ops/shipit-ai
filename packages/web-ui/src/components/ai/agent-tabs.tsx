'use client';

// The agent editor's Versions and Runs tabs.
import Link from 'next/link';
import { Badge, Banner, DataTable, EmptyState, Spinner } from '@ship-it-ui/ui';
import { IconGlyph } from '@ship-it-ui/icons';
import type { AgentVersion, Run } from '@/lib/agents-api';
import { useAgentVersions, useRuns } from '@/lib/hooks/use-agents';
import { RunStatusBadge } from './run-status-badge';
import { StartedBy } from './trigger-label';

const when = (iso: string) => new Date(iso).toLocaleString();

export function AgentVersions({
  agentId,
  publishedVersion,
}: {
  agentId: string;
  publishedVersion: number | null;
}) {
  const versions = useAgentVersions(agentId);
  if (versions.isPending) return <Spinner label="Loading versions" />;
  if (versions.isError) return <Banner tone="err">{versions.error.message}</Banner>;
  const rows = [...versions.data].sort((a, b) => b.version - a.version);
  return (
    <DataTable<AgentVersion>
      data={rows}
      rowKey={(v) => String(v.version)}
      caption="Versions"
      columns={[
        {
          key: 'version',
          header: 'Version',
          cell: (v) => (
            <span className="flex items-center gap-2">
              <span className="font-mono">v{v.version}</span>
              {v.version === publishedVersion && (
                <Badge variant="ok" size="sm">
                  Published
                </Badge>
              )}
            </span>
          ),
        },
        {
          key: 'note',
          header: 'Note',
          cell: (v) => v.note || <span className="text-text-muted">—</span>,
        },
        { key: 'by', header: 'Published by', cell: (v) => v.createdBy },
        {
          key: 'when',
          header: 'When',
          cell: (v) => <span className="text-text-muted">{when(v.createdAt)}</span>,
        },
      ]}
      emptyState={
        <EmptyState
          icon={<IconGlyph name="bot" />}
          title="Not published yet"
          description="Runs and triggers use the published version. Publish the draft to create v1."
        />
      }
    />
  );
}

export function AgentRuns({ agentId }: { agentId: string }) {
  const runs = useRuns({ agentId, limit: 50 });
  if (runs.isPending) return <Spinner label="Loading runs" />;
  if (runs.isError) return <Banner tone="err">{runs.error.message}</Banner>;
  return (
    <DataTable<Run>
      data={runs.data.items}
      rowKey={(r) => r.id}
      caption="Runs"
      columns={[
        {
          key: 'when',
          header: 'Started',
          cell: (r) => <span className="text-text-muted">{when(r.createdAt)}</span>,
        },
        { key: 'status', header: 'Status', cell: (r) => <RunStatusBadge status={r.status} /> },
        {
          key: 'version',
          header: 'Version',
          cell: (r) =>
            r.agentVersion === null ? (
              'Draft'
            ) : (
              <span className="font-mono">v{r.agentVersion}</span>
            ),
        },
        { key: 'by', header: 'Started by', cell: (r) => <StartedBy run={r} /> },
        {
          key: 'tokens',
          header: 'Tokens',
          align: 'right',
          cell: (r) => (r.inputTokens + r.outputTokens).toLocaleString(),
        },
        {
          key: 'open',
          header: <span className="sr-only">Transcript</span>,
          cell: (r) => (
            <Link href={`/ai/runs/${r.id}`} className="text-accent hover:underline">
              Open
            </Link>
          ),
        },
      ]}
      emptyState={
        <EmptyState
          icon={<IconGlyph name="activity" />}
          title="No runs yet"
          description="Runs from the test panel, Ask, the API and this agent's triggers show here."
        />
      }
    />
  );
}
