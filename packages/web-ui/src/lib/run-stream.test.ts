import { describe, it, expect, vi } from 'vitest';
import { openRunStream, type EventSourceLike } from './run-stream';

class FakeEventSource implements EventSourceLike {
  readyState = 0;
  onerror: ((event: Event) => void) | null = null;
  closed = false;
  private listeners = new Map<string, Array<(event: MessageEvent) => void>>();
  constructor(
    readonly url: string,
    readonly init: { withCredentials: boolean },
  ) {}
  addEventListener(type: string, listener: (event: MessageEvent) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  close() {
    this.closed = true;
    this.readyState = 2;
  }
  emit(type: string, data: unknown, lastEventId = '') {
    for (const l of this.listeners.get(type) ?? []) {
      l(new MessageEvent(type, { data: JSON.stringify(data), lastEventId }));
    }
  }
  fail(readyState: number) {
    this.readyState = readyState;
    this.onerror?.(new Event('error'));
  }
}

function open(afterSeq?: number) {
  let source!: FakeEventSource;
  const handlers = { onRun: vi.fn(), onMessage: vi.fn(), onEnd: vi.fn(), onError: vi.fn() };
  const close = openRunStream('run-1', handlers, {
    afterSeq,
    createEventSource: (url, init) => (source = new FakeEventSource(url, init)),
  });
  return { source, handlers, close };
}

describe('openRunStream', () => {
  it('connects to the run stream with the session cookie', () => {
    const { source } = open();
    expect(source.url).toMatch(/\/api\/runs\/run-1\/stream$/);
    expect(source.init.withCredentials).toBe(true);
  });

  it('resumes after a message it already has', () => {
    const { source } = open(4);
    expect(source.url).toMatch(/\/api\/runs\/run-1\/stream\?afterSeq=4$/);
  });

  it('hands over the run record and each transcript message', () => {
    const { source, handlers } = open();
    source.emit('run', { id: 'run-1', status: 'running' });
    source.emit('message', { seq: 0, role: 'user', content: { role: 'user', content: 'hi' } }, '0');
    expect(handlers.onRun).toHaveBeenCalledWith({ id: 'run-1', status: 'running' });
    expect(handlers.onMessage).toHaveBeenCalledWith(
      expect.objectContaining({ seq: 0, role: 'user' }),
    );
  });

  // The server ends the response after `end`; without close() the browser
  // would reconnect and replay the finished run forever.
  it('closes itself when the run ends', () => {
    const { source, handlers } = open();
    source.emit('end', { status: 'succeeded' });
    expect(handlers.onEnd).toHaveBeenCalledWith('succeeded');
    expect(source.closed).toBe(true);
  });

  it('lets the browser reconnect on a dropped connection, and reports one it gave up on', () => {
    const { source, handlers } = open();
    source.fail(0); // CONNECTING: the browser retries with Last-Event-ID
    expect(handlers.onError).not.toHaveBeenCalled();
    source.fail(2); // CLOSED: refused (403, 503) or gone for good
    expect(handlers.onError).toHaveBeenCalledTimes(1);
  });

  it('closes when the caller is done with it', () => {
    const { source, close } = open();
    close();
    expect(source.closed).toBe(true);
  });

  it('ignores an event whose data is not JSON', () => {
    const { source, handlers } = open();
    for (const l of (
      source as unknown as { listeners: Map<string, Array<(e: MessageEvent) => void>> }
    ).listeners.get('message') ?? []) {
      l(new MessageEvent('message', { data: 'not json' }));
    }
    expect(handlers.onMessage).not.toHaveBeenCalled();
  });
});
