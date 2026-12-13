// Live updates for one run over server-sent events (GET /api/runs/:id/stream).
// The server sends `run` (the record) on connect and on every status change,
// `message` (id = its sequence number) as the transcript grows, and `end` once
// the run has finished. On a dropped connection the browser reconnects by
// itself and sends Last-Event-ID, so the stream resumes where it stopped.
import { runStreamUrl, type Run, type RunMessage, type RunStatus } from './agents-api';

/** The part of the browser's EventSource this module uses. */
export interface EventSourceLike {
  readyState: number;
  onerror: ((event: Event) => void) | null;
  addEventListener(type: string, listener: (event: MessageEvent) => void): void;
  close(): void;
}

export type EventSourceFactory = (
  url: string,
  init: { withCredentials: boolean },
) => EventSourceLike;

export interface RunStreamHandlers {
  onRun?(run: Run): void;
  onMessage?(message: RunMessage): void;
  onEnd?(status: RunStatus): void;
  /** The browser gave up: the stream was refused (403, 503) or is gone. */
  onError?(): void;
}

const CLOSED = 2;

const browserEventSource: EventSourceFactory = (url, init) => new EventSource(url, init);

function parse<T>(event: MessageEvent): T | null {
  try {
    return JSON.parse(String(event.data)) as T;
  } catch {
    return null;
  }
}

/** Opens the stream; the returned function closes it. */
export function openRunStream(
  runId: string,
  handlers: RunStreamHandlers,
  opts: { afterSeq?: number; createEventSource?: EventSourceFactory } = {},
): () => void {
  const url =
    runStreamUrl(runId) + (opts.afterSeq === undefined ? '' : `?afterSeq=${opts.afterSeq}`);
  const source = (opts.createEventSource ?? browserEventSource)(url, { withCredentials: true });

  source.addEventListener('run', (event) => {
    const run = parse<Run>(event);
    if (run) handlers.onRun?.(run);
  });
  source.addEventListener('message', (event) => {
    const message = parse<RunMessage>(event);
    if (message) handlers.onMessage?.(message);
  });
  source.addEventListener('end', (event) => {
    // The server ends the response after this; closing stops a reconnect.
    source.close();
    const end = parse<{ status: RunStatus }>(event);
    if (end) handlers.onEnd?.(end.status);
  });
  source.onerror = () => {
    // While reconnecting the state is CONNECTING; only CLOSED is final.
    if (source.readyState === CLOSED) handlers.onError?.();
  };

  return () => source.close();
}
