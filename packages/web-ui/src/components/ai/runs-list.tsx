'use client';

// The Activity page (/ai/activity): every agent's runs, newest first, whatever
// started them.
import { useState } from 'react';
import Link from 'next/link';
import { Banner, Button, DataTable, EmptyState, Select, Spinner } from '@ship-it-ui/ui';
import { IconGlyph } from '@ship-it-ui/icons';
import type { Run, RunStatus } from '@/lib/agents-api';
import { useAgents, useRuns } from '@/lib/hooks/use-agents';
import { RunStatusBadge, RUN_STATUS_OPTIONS } from './run-status-badge';
import { StartedBy } from './trigger-label';

const PAGE_SIZE = 50;
const STATUS_OPTIONS = [{ value: 'all', label: 'All' }, ...RUN_STATUS_OPTIONS];

function duration({ startedAt, finishedAt }: Run): string {
  if (!startedAt || !finishedAt) return '—';
  const seconds = Math.round((Date.parse(finishedAt) - Date.parse(startedAt)) / 1000);
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
  return `${Math.floor(seconds / 3600)} h ${Math.floor((seconds % 3600) / 60)} min`;
}

export function RunsList() {
  const [status, setStatus] = useState<RunStatus | 'all'>('all');
  const [offset, setOffset] = useState(0);
  const runs = useRuns({
    status: status === 'all' ? undefined : status,
    limit: PAGE_SIZE,
    offset,
  });
  // The rows of the last page stay up while another loads; the range and the
  // empty state describe those rows, not the ones asked for.
  const loading = runs.isPlaceholderData;
  const [shown, setShown] = useState({ status, offset });
  if (!loading && (shown.status !== status || shown.offset !== offset)) {
    setShown({ status, offset });
  }
  const filtered = STATUS_OPTIONS.find((o) => o.value === shown.status && o.value !== 'all');
  // Archived agents too: their runs are still listed.
  const agents = useAgents({ includeArchived: true, limit: 200 });
  const names = new Map(agents.data?.items.map((a) => [a.id, a.name]));

  const total = runs.data?.total ?? 0;
  // Under a status filter the total can shrink past the page on screen.
  const lastOffset = Math.max(0, Math.floor((total - 1) / PAGE_SIZE) * PAGE_SIZE);
  if (runs.data && !loading && offset > lastOffset) setOffset(lastOffset);

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6 p-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-text text-[22px] font-semibold tracking-tight">Activity</h1>
          <p className="text-text-muted mt-1 text-[13px]">
            Every agent&apos;s runs, newest first. Open one for its transcript.
          </p>
        </div>
        <Select
          aria-label="Status"
          value={status}
          disabled={loading}
          options={STATUS_OPTIONS}
          onValueChange={(value) => {
            setStatus(value as RunStatus | 'all');
            setOffset(0);
          }}
        />
      </header>

      {runs.isPending && <Spinner label="Loading runs" />}
      {runs.isError && (
        <Banner tone="err" icon={<IconGlyph name="warn" />}>
          {runs.error.message}
        </Banner>
      )}
      {runs.data && (
        <DataTable<Run>
          data={runs.data.items}
          rowKey={(r) => r.id}
          caption="Runs"
          columns={[
            {
              key: 'when',
              header: 'Started',
              cell: (r) => (
                <span className="text-text-muted">{new Date(r.createdAt).toLocaleString()}</span>
              ),
            },
            {
              key: 'agent',
              header: 'Agent',
              cell: (r) => (
                <Link href={`/ai/agents/${r.agentId}`} className="text-text hover:underline">
                  {names.get(r.agentId) ?? r.agentId}
                </Link>
              ),
            },
            { key: 'by', header: 'Started by', cell: (r) => <StartedBy run={r} /> },
            { key: 'status', header: 'Status', cell: (r) => <RunStatusBadge status={r.status} /> },
            {
              key: 'tokens',
              header: 'Tokens',
              align: 'right',
              cell: (r) => (r.inputTokens + r.outputTokens).toLocaleString(),
            },
            { key: 'duration', header: 'Duration', align: 'right', cell: duration },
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
              title={filtered ? `No ${filtered.label.toLowerCase()} runs` : 'No runs yet'}
              description={
                filtered
                  ? 'Choose All to see every run.'
                  : 'Runs of every agent show here, whatever started them.'
              }
            />
          }
        />
      )}

      {total > 0 && (
        <nav aria-label="Pages" className="flex items-center justify-end gap-3">
          <span className="text-text-muted text-[12px]">
            {shown.offset + 1}–{Math.min(shown.offset + PAGE_SIZE, total)} of {total}
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={loading || offset === 0}
            onClick={() => setOffset(offset - PAGE_SIZE)}
          >
            Previous
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={loading || offset + PAGE_SIZE >= total}
            onClick={() => setOffset(offset + PAGE_SIZE)}
          >
            Next
          </Button>
        </nav>
      )}
    </div>
  );
}
