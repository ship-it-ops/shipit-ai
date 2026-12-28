'use client';

// One run (/ai/runs/[id]): who ran which agent version, how it went and what
// it cost, then the transcript with every tool call's audit detail. A run
// that is still going is followed live.
import { useMemo, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { Banner, Button, EmptyState, Spinner } from '@ship-it-ui/ui';
import { IconGlyph } from '@ship-it-ui/icons';
import { AgentApiError, cancelRun, TERMINAL_RUN_STATUSES, type Run } from '@/lib/agents-api';
import { hasCapability, useCurrentUser } from '@/lib/current-user';
import {
  useAgent,
  useCanDecide,
  useRefreshAfterDecision,
  useRun,
  useRunTranscript,
} from '@/lib/hooks/use-agents';
import { useRunStream } from '@/lib/hooks/use-run-stream';
import type { EventSourceFactory } from '@/lib/run-stream';
import { buildTranscript, mergeMessages } from '@/lib/transcript';
import { runDuration } from './run-duration';
import { RunStatusBadge } from './run-status-badge';
import { RunTranscript } from './run-transcript';
import { startedByPerson, triggerLabel } from './trigger-label';

function duration(run: Run): string {
  if (!run.startedAt) return 'not started';
  return runDuration(run) ?? 'still going';
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col">
      <dt className="text-text-muted text-[11px] tracking-wide uppercase">{label}</dt>
      <dd className="text-text m-0 text-[13px]">{children}</dd>
    </div>
  );
}

export function RunView({
  runId,
  createEventSource,
}: {
  runId: string;
  /** Tests inject a fake; browsers use EventSource. */
  createEventSource?: EventSourceFactory;
}) {
  const user = useCurrentUser();
  const loaded = useRun(runId);
  const hidden = loaded.data?.contentHidden === true;
  const readable = loaded.data !== undefined && !hidden;
  // A finished run is read once; one that is still going is followed.
  const live = readable && !TERMINAL_RUN_STATUSES.has(loaded.data.status);
  const stream = useRunStream(live ? runId : null, { createEventSource });
  // A status change (a call waiting for approval, then decided) changes the records.
  const stored = useRunTranscript(
    readable ? runId : null,
    `${stream.messages.length}:${stream.run?.status ?? loaded.data?.status ?? ''}`,
  );
  const agent = useAgent(loaded.data?.agentId ?? null);
  const canDecide = useCanDecide(agent.data?.createdBy);
  const refreshAfterDecision = useRefreshAfterDecision(runId);
  const [stopError, setStopError] = useState<string | null>(null);

  const items = useMemo(
    () =>
      buildTranscript(
        mergeMessages(stored.data?.messages ?? [], stream.messages),
        stored.data?.toolCalls ?? [],
      ),
    [stored.data, stream.messages],
  );

  if (loaded.isPending) {
    return (
      <div className="grid place-items-center p-12">
        <Spinner label="Loading run" />
      </div>
    );
  }
  if (loaded.isError) {
    const notFound = loaded.error instanceof AgentApiError && loaded.error.status === 404;
    return (
      <div className="mx-auto max-w-2xl p-6">
        <EmptyState
          titleAs="h1"
          icon={<IconGlyph name="activity" />}
          title={notFound ? 'Run not found' : 'Could not load the run'}
          description={notFound ? undefined : loaded.error.message}
        />
      </div>
    );
  }

  const run = stream.run ?? loaded.data;
  const finished = TERMINAL_RUN_STATUSES.has(run.status);
  const canStop =
    !finished &&
    hasCapability(user, 'agents:run') &&
    (run.triggeredBy === user.email || hasCapability(user, '*'));

  const stop = async () => {
    setStopError(null);
    try {
      await cancelRun(run.id);
    } catch (err) {
      setStopError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-6 p-6">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h1 className="text-text m-0 flex items-center gap-3 text-[22px] font-semibold tracking-tight">
            Run
            <RunStatusBadge status={run.status} />
          </h1>
          <p className="text-text-muted m-0 font-mono text-[12px]">{run.id}</p>
        </div>
        {canStop && (
          <Button
            variant="outline"
            size="sm"
            disabled={run.cancelRequested}
            onClick={() => void stop()}
          >
            {run.cancelRequested ? 'Stopping…' : 'Stop run'}
          </Button>
        )}
      </header>

      <dl className="border-border rounded-base m-0 grid grid-cols-2 gap-4 border p-4 sm:grid-cols-4">
        <Fact label="Agent">
          <Link href={`/ai/agents/${run.agentId}`} className="text-accent hover:underline">
            {agent.data?.name ?? 'Agent'}
          </Link>
        </Fact>
        <Fact label="Version">
          {run.agentVersion === null ? (
            'Draft'
          ) : (
            <span className="font-mono">v{run.agentVersion}</span>
          )}
        </Fact>
        {startedByPerson(run.triggerKind) && <Fact label="Started by">{run.triggeredBy}</Fact>}
        <Fact label="Trigger">{triggerLabel(run.triggerKind)}</Fact>
        {run.sourceRunId && (
          <Fact label="After run">
            <Link
              href={`/ai/runs/${run.sourceRunId}`}
              className="text-accent font-mono [overflow-wrap:anywhere] hover:underline"
            >
              {run.sourceRunId}
            </Link>
          </Fact>
        )}
        <Fact label="Started">{new Date(run.createdAt).toLocaleString()}</Fact>
        <Fact label="Duration">{duration(run)}</Fact>
        <Fact label="Tokens">
          <span
            title={`${run.inputTokens.toLocaleString()} in, ${run.outputTokens.toLocaleString()} out`}
          >
            {(run.inputTokens + run.outputTokens).toLocaleString()}
          </span>
        </Fact>
        <Fact label="Model steps">{run.steps}</Fact>
      </dl>

      {run.status === 'failed' && (
        <Banner tone="err" icon={<IconGlyph name="warn" />}>
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {run.error?.message ||
              (run.error ? `The run failed (${run.error.code}).` : 'The run failed.')}
          </span>
        </Banner>
      )}
      {run.status === 'waiting_approval' && (
        <Banner tone="warn">This run is waiting for a person to approve a tool call.</Banner>
      )}
      {run.status === 'waiting_input' && (
        <Banner tone="accent">
          This conversation is waiting for a reply where it was started.
        </Banner>
      )}
      {stopError && <Banner tone="err">{stopError}</Banner>}
      {stream.state === 'error' && (
        <Banner tone="warn">Live updates stopped. Reload the page to see the latest.</Banner>
      )}
      {run.warnings.length > 0 && (
        <ul className="text-text-muted m-0 flex list-disc flex-col gap-1 pl-5 text-[12px]">
          {run.warnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      )}

      {hidden ? (
        <Banner tone="accent">
          You can see that this run happened, but not what was in it. A run&apos;s content is shown
          to the person who started it, the agent&apos;s author and admins.
        </Banner>
      ) : stored.isError ? (
        <Banner tone="err">{stored.error.message}</Banner>
      ) : (
        <RunTranscript
          items={items}
          detail="full"
          canDecide={canDecide}
          onDecided={refreshAfterDecision}
          streaming={
            !finished && run.status !== 'waiting_input' && run.status !== 'waiting_approval'
          }
          userInitial={run.triggeredBy.charAt(0).toUpperCase()}
          emptyText={stored.isPending ? 'Loading the transcript…' : 'Nothing in this run yet.'}
        />
      )}
    </div>
  );
}
