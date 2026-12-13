import { describe, it, expect } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { EventSourceLike } from '../run-stream';
import { useRunStream } from './use-run-stream';

class FakeEventSource implements EventSourceLike {
  static all: FakeEventSource[] = [];
  readyState = 0;
  onerror: ((event: Event) => void) | null = null;
  closed = false;
  private listeners = new Map<string, Array<(event: MessageEvent) => void>>();
  constructor(readonly url: string) {
    FakeEventSource.all.push(this);
  }
  addEventListener(type: string, listener: (event: MessageEvent) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  close() {
    this.closed = true;
    this.readyState = 2;
  }
  emit(type: string, data: unknown) {
    for (const l of this.listeners.get(type) ?? []) {
      l(new MessageEvent(type, { data: JSON.stringify(data) }));
    }
  }
}

const factory = (url: string) => new FakeEventSource(url);
const message = (seq: number, text: string) => ({
  runId: 'r1',
  seq,
  role: 'user',
  content: { role: 'user', content: text },
  createdAt: '2026-10-04T00:00:00Z',
});

describe('useRunStream', () => {
  it('collects the run and its messages, without duplicates, in order', () => {
    FakeEventSource.all = [];
    const { result } = renderHook(() => useRunStream('r1', { createEventSource: factory }));
    const source = FakeEventSource.all[0]!;
    act(() => {
      source.emit('run', { id: 'r1', status: 'running' });
      source.emit('message', message(1, 'b'));
      source.emit('message', message(0, 'a'));
      source.emit('message', message(1, 'b'));
    });
    expect(result.current.run).toMatchObject({ status: 'running' });
    expect(result.current.messages.map((m) => m.seq)).toEqual([0, 1]);
    expect(result.current.state).toBe('live');
  });

  it('reports the end of the run', () => {
    FakeEventSource.all = [];
    const { result } = renderHook(() => useRunStream('r1', { createEventSource: factory }));
    act(() => FakeEventSource.all[0]!.emit('end', { status: 'succeeded' }));
    expect(result.current.state).toBe('ended');
  });

  it('reports a stream the browser gave up on', () => {
    FakeEventSource.all = [];
    const { result } = renderHook(() => useRunStream('r1', { createEventSource: factory }));
    const source = FakeEventSource.all[0]!;
    act(() => {
      source.readyState = 2;
      source.onerror?.(new Event('error'));
    });
    expect(result.current.state).toBe('error');
  });

  it('starts over for another run and closes the old stream', () => {
    FakeEventSource.all = [];
    const { result, rerender } = renderHook(
      ({ id }: { id: string | null }) => useRunStream(id, { createEventSource: factory }),
      { initialProps: { id: 'r1' as string | null } },
    );
    act(() => FakeEventSource.all[0]!.emit('message', message(0, 'a')));
    rerender({ id: 'r2' });
    expect(FakeEventSource.all[0]!.closed).toBe(true);
    expect(FakeEventSource.all[1]!.url).toMatch(/\/api\/runs\/r2\/stream$/);
    expect(result.current.messages).toEqual([]);
  });

  it('does nothing without a run, and closes on unmount', () => {
    FakeEventSource.all = [];
    const { result, rerender, unmount } = renderHook(
      ({ id }: { id: string | null }) => useRunStream(id, { createEventSource: factory }),
      { initialProps: { id: null as string | null } },
    );
    expect(FakeEventSource.all).toHaveLength(0);
    expect(result.current.state).toBe('idle');
    rerender({ id: 'r1' });
    unmount();
    expect(FakeEventSource.all[0]!.closed).toBe(true);
  });
});
