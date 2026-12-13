'use client';

import { useEffect, useState } from 'react';
import type { Run, RunMessage } from '@/lib/agents-api';
import { openRunStream, type EventSourceFactory } from '@/lib/run-stream';
import { mergeMessages } from '@/lib/transcript';

export type RunStreamState = 'idle' | 'connecting' | 'live' | 'ended' | 'error';

export interface RunStreamView {
  run: Run | null;
  messages: RunMessage[];
  state: RunStreamState;
}

const IDLE: RunStreamView = { run: null, messages: [], state: 'idle' };
const CONNECTING: RunStreamView = { run: null, messages: [], state: 'connecting' };

/**
 * Follows one run live: its record and its transcript, as the server streams
 * them. A chat run's stream stays open between turns; it ends with the run.
 * Pass null to follow nothing.
 */
export function useRunStream(
  runId: string | null,
  opts: { createEventSource?: EventSourceFactory } = {},
): RunStreamView {
  // Keyed by run, so switching runs starts from empty without resetting state
  // inside the effect.
  const [view, setView] = useState<RunStreamView & { runId: string | null }>({
    ...IDLE,
    runId: null,
  });
  const { createEventSource } = opts;

  useEffect(() => {
    if (!runId) return;
    const update = (change: (v: RunStreamView) => Partial<RunStreamView>) =>
      setView((current) => {
        const base = current.runId === runId ? current : { ...CONNECTING, runId };
        return { ...base, ...change(base) };
      });
    const live = (v: RunStreamView) => (v.state === 'ended' ? v.state : 'live');
    return openRunStream(
      runId,
      {
        onRun: (run) => update((v) => ({ run, state: live(v) })),
        onMessage: (message) =>
          update((v) => ({ messages: mergeMessages(v.messages, [message]), state: live(v) })),
        onEnd: () => update(() => ({ state: 'ended' })),
        onError: () => update(() => ({ state: 'error' })),
      },
      { createEventSource },
    );
  }, [runId, createEventSource]);

  if (!runId) return IDLE;
  if (view.runId !== runId) return CONNECTING;
  return { run: view.run, messages: view.messages, state: view.state };
}
