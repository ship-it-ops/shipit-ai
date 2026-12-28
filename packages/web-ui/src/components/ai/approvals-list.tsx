'use client';

// The Approvals tab of Activity: the tool calls waiting for a person, newest
// first, each with its service and effect, its full input (the exact input an
// approval binds) and its decision buttons. The server lists only what the
// caller may decide.
import { useState } from 'react';
import Link from 'next/link';
import { Banner, Button, DataTable, EmptyState, Spinner } from '@ship-it-ui/ui';
import { IconGlyph } from '@ship-it-ui/icons';
import type { Approval } from '@/lib/agents-api';
import { useApprovals, useRefreshAfterDecision } from '@/lib/hooks/use-agents';
import { ApprovalActions } from './approval-actions';

const PAGE_SIZE = 50;

function formatInput(input: unknown): string {
  return typeof input === 'string' ? input : JSON.stringify(input, null, 2);
}

function Decide({ approval }: { approval: Approval }) {
  const refresh = useRefreshAfterDecision(approval.runId);
  return <ApprovalActions approvalId={approval.id} onDecided={refresh} />;
}

export function ApprovalsList() {
  const [offset, setOffset] = useState(0);
  const approvals = useApprovals({ status: 'pending', limit: PAGE_SIZE, offset });
  const loading = approvals.isPlaceholderData;
  const total = approvals.data?.total ?? 0;
  // Decisions shrink the list: step back when the page on screen is past the end.
  const lastOffset = Math.max(0, Math.floor((total - 1) / PAGE_SIZE) * PAGE_SIZE);
  if (approvals.data && !loading && !approvals.isFetching && offset > lastOffset) {
    setOffset(lastOffset);
  }

  return (
    <div className="flex flex-col gap-6">
      {approvals.isPending && <Spinner label="Loading approvals" />}
      {approvals.isError && (
        <Banner tone="err" icon={<IconGlyph name="warn" />}>
          {approvals.error.message}
        </Banner>
      )}
      {approvals.data && (
        <DataTable<Approval>
          data={approvals.data.items}
          rowKey={(a) => a.id}
          caption="Approvals"
          columns={[
            {
              key: 'requested',
              header: 'Requested',
              cell: (a) => (
                <span className="text-text-muted">{new Date(a.requestedAt).toLocaleString()}</span>
              ),
            },
            {
              key: 'agent',
              header: 'Agent',
              cell: (a) => (
                <Link href={`/ai/agents/${a.agentId}`} className="text-text hover:underline">
                  {a.agentName}
                </Link>
              ),
            },
            {
              key: 'tool',
              header: 'Tool',
              cell: (a) => (
                <div className="flex flex-col gap-0.5">
                  <span className="font-mono text-[12px]">{a.toolId}</span>
                  <span className="text-text-muted text-[12px]">
                    {a.service ?? 'unknown service'} · {a.effect ?? 'unknown effect'}
                  </span>
                </div>
              ),
            },
            {
              key: 'input',
              header: 'Input',
              cell: (a) => (
                <div className="flex flex-col gap-1">
                  <span>{a.summary}</span>
                  <details>
                    <summary className="cursor-pointer text-[12px]">Full input</summary>
                    <pre className="bg-panel-2 m-0 mt-1 max-h-80 overflow-auto rounded p-2 font-mono text-[12px] break-all whitespace-pre-wrap">
                      {formatInput(a.input)}
                    </pre>
                  </details>
                </div>
              ),
            },
            {
              key: 'expires',
              header: 'Expires',
              cell: (a) => (
                <span className="text-text-muted">{new Date(a.expiresAt).toLocaleString()}</span>
              ),
            },
            {
              key: 'decide',
              header: <span className="sr-only">Decision</span>,
              cell: (a) => <Decide approval={a} />,
            },
            {
              key: 'open',
              header: <span className="sr-only">Run</span>,
              cell: (a) => (
                <Link href={`/ai/runs/${a.runId}`} className="text-accent hover:underline">
                  Open run
                </Link>
              ),
            },
          ]}
          emptyState={
            <EmptyState
              titleAs="h2"
              icon={<IconGlyph name="check" />}
              title="Nothing is waiting for approval"
              description="Tool calls that need a person show here."
            />
          }
        />
      )}

      {total > 0 && (
        <nav aria-label="Approval pages" className="flex items-center justify-end gap-3">
          <span className="text-text-muted text-[12px]">
            {offset + 1}–{Math.min(offset + PAGE_SIZE, total)} of {total}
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
