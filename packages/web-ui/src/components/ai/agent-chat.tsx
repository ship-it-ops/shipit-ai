'use client';

// A conversation with one agent: the first question starts a chat run, later
// ones go to the same run while it waits for input. Used by Ask (published
// agents) and by the editor's test panel (the saved draft).
import { useMemo, useState } from 'react';
import Link from 'next/link';
import { Banner, Button } from '@ship-it-ui/ui';
import { AskBar } from '@ship-it-ui/shipit';
import {
  AgentApiError,
  cancelRun,
  sendRunMessage,
  startRun,
  TERMINAL_RUN_STATUSES,
} from '@/lib/agents-api';
import { useRunStream } from '@/lib/hooks/use-run-stream';
import type { EventSourceFactory } from '@/lib/run-stream';
import { buildTranscript } from '@/lib/transcript';
import { RunTranscript } from './run-transcript';

export interface AgentChatProps {
  agentId: string;
  /** Run the agent's saved draft instead of its published version. */
  draft?: boolean;
  placeholder?: string;
  emptyText?: string;
  userInitial?: string;
  /** Tests inject a fake; browsers use EventSource. */
  createEventSource?: EventSourceFactory;
}

function describe(err: unknown): string {
  if (err instanceof AgentApiError && err.checks?.length) {
    return `${err.message} ${err.checks
      .filter((c) => !c.ok)
      .map((c) => c.detail)
      .join(' ')}`;
  }
  return err instanceof Error ? err.message : String(err);
}

export function AgentChat({
  agentId,
  draft = false,
  placeholder = 'Ask a question…',
  emptyText,
  userInitial,
  createEventSource,
}: AgentChatProps) {
  const [runId, setRunId] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const stream = useRunStream(runId, { createEventSource });
  const items = useMemo(() => buildTranscript(stream.messages), [stream.messages]);

  const run = stream.run;
  const finished = run !== null && TERMINAL_RUN_STATUSES.has(run.status);
  const working =
    sending ||
    (runId !== null &&
      stream.state !== 'error' &&
      (run === null || run.status === 'queued' || run.status === 'running'));

  const submit = async (input: string) => {
    setError(null);
    setSending(true);
    try {
      if (runId === null || finished) {
        const started = await startRun(agentId, { input, mode: 'chat', draft });
        setRunId(started.id);
      } else {
        await sendRunMessage(runId, input);
      }
      setText('');
    } catch (err) {
      setError(describe(err));
    } finally {
      setSending(false);
    }
  };

  const stop = async () => {
    if (!runId) return;
    try {
      await cancelRun(runId);
    } catch (err) {
      setError(describe(err));
    }
  };

  const reset = () => {
    setRunId(null);
    setError(null);
  };

  return (
    <div className="flex flex-col gap-4">
      {runId !== null && (
        <div className="flex items-center justify-between text-[12px]">
          <Link href={`/ai/runs/${runId}`} className="text-accent hover:underline">
            Open run
          </Link>
          <Button variant="ghost" size="sm" onClick={reset}>
            New conversation
          </Button>
        </div>
      )}

      <RunTranscript
        items={items}
        streaming={working}
        userInitial={userInitial}
        emptyText={emptyText}
      />

      {run?.status === 'failed' && (
        // Error text can be one long unbroken string (a provider's raw message).
        <Banner tone="err">
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {run.error?.message || 'The run failed.'}
          </span>
        </Banner>
      )}
      {run?.status === 'cancelled' && <Banner tone="warn">The run was stopped.</Banner>}
      {stream.state === 'error' && (
        <Banner tone="warn">Live updates stopped. Open the run to see where it got to.</Banner>
      )}
      {error && (
        <Banner tone="err">
          <span className="min-w-0 [overflow-wrap:anywhere]">{error}</span>
        </Banner>
      )}

      <div className="flex flex-col gap-2">
        <AskBar
          value={text}
          onValueChange={setText}
          onSubmit={(value) => void submit(value)}
          placeholder={placeholder}
          disabled={working}
          streaming={working}
          maxWidth="100%"
        />
        {working && runId !== null && (
          <div>
            <Button
              variant="outline"
              size="sm"
              disabled={run?.cancelRequested}
              onClick={() => void stop()}
            >
              Stop
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
