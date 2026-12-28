import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RunTokens } from '@shipit-ai/agents';
import { graphWriteTools } from '../tools/graph-write-tools.js';
import type { ToolContext } from '../tools/runner-tool.js';

const tokens = RunTokens.fromBase64Key(randomBytes(32).toString('base64'))!;
const RUN_ID = '3f2b8c1e-5a4d-4e6f-9b7a-1c2d3e4f5a6b';
const context = (signal = new AbortController().signal): ToolContext => ({
  runId: RUN_ID,
  agentId: 'agent-1',
  signal,
});

interface Seen {
  url: string;
  init: RequestInit;
}

/** A fetch that records each request and answers with the next response. */
function recorder(...answers: Array<() => Response>) {
  const seen: Seen[] = [];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), init: init ?? {} });
    return (answers[Math.min(seen.length, answers.length) - 1] ?? answers[0]!)();
  }) as typeof fetch;
  return { seen, fetchFn };
}

const json = (status: number, body: unknown) => () =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

function toolsOver(fetchFn: typeof fetch, extra: { timeoutMs?: number } = {}) {
  const list = graphWriteTools({ apiUrl: 'http://api:3001', tokens, fetch: fetchFn, ...extra });
  const byId = (id: string) => list.find((t) => t.descriptor.id === id)!;
  const run = async (id: string, input: unknown, ctx = context()) => {
    const tool = byId(id);
    const parsed = tool.parse(input);
    if (!parsed.ok) throw new Error(parsed.message);
    return tool.execute(parsed.value, ctx);
  };
  return { list, byId, run };
}

afterEach(() => vi.useRealTimers());

describe('graphWriteTools', () => {
  it('offers the four tools', () => {
    const { list } = toolsOver(recorder(json(200, {})).fetchFn);
    expect(list.map((t) => t.descriptor.id)).toEqual([
      'graph.set_property',
      'graph.revert_property',
      'graph.add_relation',
      'graph.remove_relation',
    ]);
  });

  it('checks input with the descriptor schema', () => {
    const { byId } = toolsOver(recorder(json(200, {})).fetchFn);
    expect(byId('graph.set_property').parse({ entityId: 'a', propertyKey: 'k', value: 3 })).toEqual(
      expect.objectContaining({ ok: false }),
    );
  });

  it('sets a property through the API as the agent', async () => {
    const { seen, fetchFn } = recorder(json(200, { ok: true }));
    const { run } = toolsOver(fetchFn);
    const out = await run('graph.set_property', {
      entityId: 'svc/payments api',
      propertyKey: 'tier',
      value: 'gold',
      evidence: 'the runbook',
    });
    expect(out).toEqual({ ok: true });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe('http://api:3001/api/claims/svc%2Fpayments%20api/tier/manual');
    const init = seen[0]!.init;
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('error');
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe(`Bearer ${tokens.mint(RUN_ID)}`);
    expect(tokens.verify(headers.get('authorization')!.slice('Bearer '.length))).toBe(RUN_ID);
    expect(headers.get('content-type')).toBe('application/json');
    expect(JSON.parse(init.body as string)).toEqual({ value: 'gold', evidence: 'the runbook' });
  });

  it('reverts a property with a DELETE and no body', async () => {
    const { seen, fetchFn } = recorder(json(200, { reverted: true }));
    const { run } = toolsOver(fetchFn);
    await run('graph.revert_property', { entityId: 'a', propertyKey: 'tier' });
    expect(seen[0]!.url).toBe('http://api:3001/api/claims/a/tier/manual');
    expect(seen[0]!.init.method).toBe('DELETE');
    expect(seen[0]!.init.body).toBeUndefined();
  });

  it('adds a relation with its properties in the body', async () => {
    const { seen, fetchFn } = recorder(json(201, { created: true }));
    const { run } = toolsOver(fetchFn);
    const out = await run('graph.add_relation', {
      from: 'a',
      to: 'b',
      type: 'OWNS',
      properties: { since: 2024 },
    });
    expect(out).toEqual({ created: true });
    expect(seen[0]!.url).toBe('http://api:3001/api/relations');
    expect(seen[0]!.init.method).toBe('POST');
    expect(JSON.parse(seen[0]!.init.body as string)).toEqual({
      from: 'a',
      to: 'b',
      type: 'OWNS',
      properties: { since: 2024 },
    });
  });

  it('removes a relation with its identity in the body', async () => {
    const { seen, fetchFn } = recorder(json(200, { removed: true }));
    const { run } = toolsOver(fetchFn);
    await run('graph.remove_relation', { from: 'a', to: 'b', type: 'OWNS' });
    expect(seen[0]!.url).toBe('http://api:3001/api/relations');
    expect(seen[0]!.init.method).toBe('DELETE');
    expect(new Headers(seen[0]!.init.headers).get('content-type')).toBe('application/json');
    expect(JSON.parse(seen[0]!.init.body as string)).toEqual({ from: 'a', to: 'b', type: 'OWNS' });
  });

  it('ignores a trailing slash on the API URL', async () => {
    const { seen, fetchFn } = recorder(json(200, {}));
    const list = graphWriteTools({ apiUrl: 'http://api:3001/', tokens, fetch: fetchFn });
    const tool = list.find((t) => t.descriptor.id === 'graph.add_relation')!;
    await tool.execute({ from: 'a', to: 'b', type: 'T' }, context());
    expect(seen[0]!.url).toBe('http://api:3001/api/relations');
  });

  it('reports the API’s refusal to the model', async () => {
    const { fetchFn } = recorder(
      json(409, {
        error: { code: 'CONNECTOR_EDGE', message: 'That relation belongs to a connector.' },
      }),
    );
    const { run } = toolsOver(fetchFn);
    await expect(
      run('graph.remove_relation', { from: 'a', to: 'b', type: 'OWNS' }),
    ).rejects.toThrow('That relation belongs to a connector.');
  });

  it('reads the rate limiter’s flat answer, and falls back to the status', async () => {
    const limited = recorder(
      json(429, {
        statusCode: 429,
        error: 'Too Many Requests',
        message: 'Rate limit exceeded, retry in 1 minute',
      }),
    );
    await expect(
      toolsOver(limited.fetchFn).run('graph.set_property', {
        entityId: 'a',
        propertyKey: 'k',
        value: 'v',
      }),
    ).rejects.toThrow('Rate limit exceeded, retry in 1 minute');

    const bare = recorder(() => new Response('<html>bad gateway</html>', { status: 502 }));
    await expect(
      toolsOver(bare.fetchFn).run('graph.add_relation', { from: 'a', to: 'b', type: 'T' }),
    ).rejects.toThrow('The API answered 502.');
  });

  it('never puts the token in an error', async () => {
    const { fetchFn } = recorder(json(401, { error: { code: 'UNAUTHORIZED', message: 'No.' } }));
    const err = await toolsOver(fetchFn)
      .run('graph.add_relation', { from: 'a', to: 'b', type: 'T' })
      .catch((e: Error) => e);
    expect(String((err as Error).message)).not.toContain(tokens.mint(RUN_ID));
    expect(String((err as Error).stack)).not.toContain(tokens.mint(RUN_ID));
  });

  it('treats nothing to remove as done', async () => {
    const { fetchFn } = recorder(() => new Response(null, { status: 204 }));
    const { run } = toolsOver(fetchFn);
    expect(await run('graph.remove_relation', { from: 'a', to: 'b', type: 'OWNS' })).toEqual({
      removed: false,
      message: 'There was nothing of this agent’s to remove.',
    });
  });

  it('gives up after 15 seconds', async () => {
    vi.useFakeTimers();
    const hang = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason));
      })) as unknown as typeof fetch;
    const { run } = toolsOver(hang);
    const result = run('graph.add_relation', { from: 'a', to: 'b', type: 'T' }).catch(
      (e: Error) => e,
    );
    await vi.advanceTimersByTimeAsync(14_999);
    let settled = false;
    void result.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect(((await result) as Error).message).toBe('The API did not answer within 15 seconds.');
  });

  it.each([
    ['cancelled', 'cancelled'],
    ['lease_lost', 'lease was lost'],
  ])('stops with a message when the run is %s', async (reason, named) => {
    const hang = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason));
      })) as unknown as typeof fetch;
    const { run } = toolsOver(hang);
    const control = new AbortController();
    const result = run(
      'graph.add_relation',
      { from: 'a', to: 'b', type: 'T' },
      context(control.signal),
    ).catch((e: unknown) => e);
    // The loop aborts with a plain string, not an Error.
    control.abort(reason);
    const err = await result;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain(named);
    expect((err as Error).message).toContain('may or may not have been made');
  });
});
