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
import {
  useAgent,
  useCanDecide,
  useRefreshAfterDecision,
  useRunTranscript,
} from '@/lib/hooks/use-agents';
import { useRunStream } from '@/lib/hooks/use-run-stream';
import type { EventSourceFactory } from '@/lib/run-stream';
import { buildTranscript, type TranscriptItem } from '@/lib/transcript';
import { RunTranscript } from './run-transcript';

export interface AgentChatProps {
  agentId: string;
  /** Run the agent's saved draft instead of its published version. */
  draft?: boolean;
  /**
   * The saved draft's revision. A run keeps the definition it started with,
   * so after a save the next question starts a new conversation.
   */
  draftRevision?: number;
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
  draftRevision,
  placeholder = 'Ask a question…',
  emptyText,
  userInitial,
  createEventSource,
}: AgentChatProps) {
  const [runId, setRunId] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [runRevision, setRunRevision] = useState<number | undefined>(undefined);
  const [followUp, setFollowUp] = useState<{
    text: string;
    /** updatedAt of the run the API re-queued. */
    after: string;
    /** The last message this chat had when the question was sent. */
    lastSeq: number;
  } | null>(null);
  const stream = useRunStream(runId, { createEventSource });
  const run = stream.run;
  // The audit records say which calls wait for a person; they follow the
  // stream's messages and the run's status.
  const stored = useRunTranscript(runId, `${stream.messages.length}:${run?.status ?? ''}`);
  const canDecide = useCanDecide(useAgent(agentId).data?.createdBy);
  // The run's status comes from the stream, which sends a `run` event when a
  // decision lets the run go on; a decision only needs the records reloaded.
  const refreshAfterDecision = useRefreshAfterDecision(runId);
  const transcript = useMemo(
    () => buildTranscript(stream.messages, stored.data?.toolCalls ?? []),
    [stream.messages, stored.data],
  );

  const finished = run !== null && TERMINAL_RUN_STATUSES.has(run.status);
  // The API stores a follow-up and re-queues the run without telling the
  // stream, so until the stream's copy of the run is as new as the queued one
  // it still reads waiting_input. Hold the composer and show the question.
  const followUpPending =
    followUp !== null &&
    run !== null &&
    run.status === 'waiting_input' &&
    Date.parse(run.updatedAt) < Date.parse(followUp.after);
  const followUpArrived =
    followUp !== null && stream.messages.some((m) => m.role === 'user' && m.seq > followUp.lastSeq);
  const items: TranscriptItem[] =
    followUp !== null && !followUpArrived
      ? [...transcript, { kind: 'user', seq: Number.MAX_SAFE_INTEGER, text: followUp.text }]
      : transcript;
  const draftChanged =
    draft && runId !== null && draftRevision !== undefined && runRevision !== draftRevision;
  const working =
    sending ||
    followUpPending ||
    (runId !== null &&
      stream.state !== 'error' &&
      (run === null ||
        run.status === 'queued' ||
        run.status === 'running' ||
        run.status === 'waiting_approval'));

  const submit = async (input: string) => {
    // AskBar submits on ⌘↵ even while its button is disabled.
    if (working) return;
    setError(null);
    setSending(true);
    try {
      if (runId === null || finished || draftChanged) {
        const started = await startRun(agentId, { input, mode: 'chat', draft });
        setRunId(started.id);
        setRunRevision(draftRevision);
        setFollowUp(null);
      } else {
        const lastSeq = stream.messages.reduce((last, m) => Math.max(last, m.seq), -1);
        const queued = await sendRunMessage(runId, input);
        setFollowUp({ text: input, after: queued.updatedAt, lastSeq });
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
    setFollowUp(null);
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
        canDecide={canDecide}
        onDecided={refreshAfterDecision}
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
      {draftChanged && !finished && (
        <Banner tone="warn">
          The draft has changed since this conversation started. Your next question starts a new
          conversation with the saved draft.
        </Banner>
      )}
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
