import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  AgentApiError,
  archiveAgent,
  cancelRun,
  decideApproval,
  deleteTrigger,
  fetchAiStatus,
  getAgent,
  getRunMessages,
  listAgents,
  listApprovals,
  listRuns,
  publishAgent,
  rotateTriggerSecret,
  sendRunMessage,
  startRun,
  updateAgent,
  updateTrigger,
  webhookUrl,
  type Trigger,
} from './agents-api';
import { clientConfig } from './client-config';

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function lastCall(): { url: string; init: RequestInit } {
  const calls = vi.mocked(fetch).mock.calls;
  const [url, init] = calls[calls.length - 1]!;
  return { url: String(url), init: init ?? {} };
}

describe('agents API client', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends the session cookie on every call', async () => {
    vi.mocked(fetch).mockResolvedValue(
      json({ available: true, definitionsAvailable: true, checks: [] }),
    );
    await fetchAiStatus();
    expect(lastCall().url).toMatch(/\/api\/ai\/status$/);
    expect(lastCall().init.credentials).toBe('include');
  });

  it('reads an agent with its revision', async () => {
    vi.mocked(fetch).mockResolvedValue(json({ id: 'a1', revision: 4 }, 200, { ETag: '"4"' }));
    const agent = await getAgent('a1');
    expect(agent.revision).toBe(4);
    expect(lastCall().url).toMatch(/\/api\/agents\/a1$/);
  });

  it('saves a draft with the revision it was read at as If-Match', async () => {
    vi.mocked(fetch).mockResolvedValue(json({ id: 'a1', revision: 5 }));
    await updateAgent('a1', 4, { name: 'Triage' });
    const { url, init } = lastCall();
    expect(url).toMatch(/\/api\/agents\/a1$/);
    expect(init.method).toBe('PUT');
    expect(new Headers(init.headers).get('If-Match')).toBe('"4"');
    expect(JSON.parse(String(init.body))).toEqual({ name: 'Triage' });
  });

  // The editor offers "reload" with the server's revision instead of
  // refetching to find out what it is.
  it('turns a 409 VERSION_CONFLICT into an error carrying the server revision', async () => {
    vi.mocked(fetch).mockResolvedValue(
      json(
        { error: { code: 'VERSION_CONFLICT', message: 'Agent a1 changed' }, serverRevision: 7 },
        409,
      ),
    );
    const err = await updateAgent('a1', 4, { name: 'x' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentApiError);
    expect(err).toMatchObject({ status: 409, code: 'VERSION_CONFLICT', serverRevision: 7 });
  });

  it('keeps the validation issues of a 400 so fields can show them', async () => {
    vi.mocked(fetch).mockResolvedValue(
      json(
        {
          error: { code: 'VALIDATION_ERROR', message: 'name is required.' },
          issues: [{ path: 'name', code: 'INVALID', message: 'name is required.' }],
        },
        400,
      ),
    );
    const err = (await updateAgent('a1', 4, { name: '' }).catch(
      (e: unknown) => e,
    )) as AgentApiError;
    expect(err.code).toBe('VALIDATION_ERROR');
    expect(err.message).toBe('name is required.');
    expect(err.issues).toEqual([{ path: 'name', code: 'INVALID', message: 'name is required.' }]);
  });

  it('keeps the failing checks of a 503 AI_UNAVAILABLE', async () => {
    vi.mocked(fetch).mockResolvedValue(
      json(
        {
          error: {
            code: 'AI_UNAVAILABLE',
            message: 'Agent features are not available on this server.',
          },
          checks: [{ name: 'runner', ok: false, detail: 'No agent runner is running.' }],
        },
        503,
      ),
    );
    const err = (await startRun('a1', { input: 'hi' }).catch((e: unknown) => e)) as AgentApiError;
    expect(err.status).toBe(503);
    expect(err.checks).toEqual([
      { name: 'runner', ok: false, detail: 'No agent runner is running.' },
    ]);
  });

  it('falls back to the status when the error body is not JSON', async () => {
    vi.mocked(fetch).mockResolvedValue(new Response('upstream timeout', { status: 502 }));
    const err = (await getAgent('a1').catch((e: unknown) => e)) as AgentApiError;
    expect(err).toBeInstanceOf(AgentApiError);
    expect(err).toMatchObject({ status: 502, code: 'HTTP_502' });
  });

  it('publishes with If-Match and a note', async () => {
    vi.mocked(fetch).mockResolvedValue(
      json({ agent: { id: 'a1', revision: 6 }, version: { version: 2 } }),
    );
    const result = await publishAgent('a1', 5, 'first cut');
    const { url, init } = lastCall();
    expect(url).toMatch(/\/api\/agents\/a1\/publish$/);
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('If-Match')).toBe('"5"');
    expect(JSON.parse(String(init.body))).toEqual({ note: 'first cut' });
    expect(result.version.version).toBe(2);
  });

  it('archives with If-Match and expects no body back', async () => {
    vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 204 }));
    await archiveAgent('a1', 6);
    const { init } = lastCall();
    expect(init.method).toBe('DELETE');
    expect(new Headers(init.headers).get('If-Match')).toBe('"6"');
  });

  it('starts a draft chat run', async () => {
    vi.mocked(fetch).mockResolvedValue(json({ id: 'r1', status: 'queued' }, 201));
    const run = await startRun('a1', { input: 'Who owns checkout?', mode: 'chat', draft: true });
    const { url, init } = lastCall();
    expect(url).toMatch(/\/api\/agents\/a1\/runs$/);
    expect(JSON.parse(String(init.body))).toEqual({
      input: 'Who owns checkout?',
      mode: 'chat',
      draft: true,
    });
    expect(run.id).toBe('r1');
  });

  it('asks for a page of agents of the size given', async () => {
    vi.mocked(fetch).mockResolvedValue(json({ items: [], total: 0 }));
    await listAgents({ limit: 200 });
    expect(lastCall().url).toMatch(/\/api\/agents\?limit=200$/);
    vi.mocked(fetch).mockResolvedValue(json({ items: [], total: 0 }));
    await listAgents();
    expect(lastCall().url).toMatch(/\/api\/agents$/);
  });

  it('lists runs with only the filters given', async () => {
    vi.mocked(fetch).mockResolvedValue(json({ items: [], total: 0 }));
    await listRuns({ agentId: 'a1', limit: 20 });
    expect(lastCall().url).toMatch(/\/api\/runs\?agentId=a1&limit=20$/);
  });

  it('reads the transcript after a sequence number', async () => {
    vi.mocked(fetch).mockResolvedValue(json({ messages: [], toolCalls: [] }));
    await getRunMessages('r1', 4);
    expect(lastCall().url).toMatch(/\/api\/runs\/r1\/messages\?afterSeq=4$/);
  });

  it('sends a chat message and cancels a run', async () => {
    vi.mocked(fetch).mockResolvedValue(json({ id: 'r1', status: 'queued' }, 202));
    await sendRunMessage('r1', 'And who is on call?');
    expect(lastCall().url).toMatch(/\/api\/runs\/r1\/messages$/);
    expect(JSON.parse(String(lastCall().init.body))).toEqual({ text: 'And who is on call?' });

    vi.mocked(fetch).mockResolvedValue(
      json({ id: 'r1', status: 'running', cancelRequested: true }),
    );
    await cancelRun('r1');
    expect(lastCall().url).toMatch(/\/api\/runs\/r1\/cancel$/);
    expect(lastCall().init.method).toBe('POST');
  });

  it('sends a decision to the API', async () => {
    vi.mocked(fetch).mockResolvedValue(json({ approval: { id: 'ap1', status: 'denied' } }));
    await decideApproval('ap1', 'deny', 'not now');
    expect(lastCall().url).toMatch(/\/api\/approvals\/ap1\/decision$/);
    expect(lastCall().init.method).toBe('POST');
    expect(JSON.parse(String(lastCall().init.body))).toEqual({
      decision: 'deny',
      reason: 'not now',
    });

    vi.mocked(fetch).mockResolvedValue(json({ approval: { id: 'ap1', status: 'approved' } }));
    await decideApproval('ap1', 'approve');
    expect(JSON.parse(String(lastCall().init.body))).toEqual({ decision: 'approve' });
  });

  it('lists approvals with a status and a page', async () => {
    vi.mocked(fetch).mockResolvedValue(json({ items: [], total: 0 }));
    await listApprovals({ status: 'pending', limit: 20, offset: 40 });
    expect(lastCall().url).toMatch(/\/api\/approvals\?status=pending&limit=20&offset=40$/);
  });

  it('sends If-Match with a trigger update, delete and secret replacement', async () => {
    vi.mocked(fetch).mockResolvedValue(json({ id: 't1', revision: 3 }));
    await updateTrigger('t1', 2, { enabled: false });
    expect(lastCall().url).toMatch(/\/api\/triggers\/t1$/);
    expect(lastCall().init.method).toBe('PUT');
    expect(new Headers(lastCall().init.headers).get('If-Match')).toBe('"2"');
    expect(JSON.parse(String(lastCall().init.body))).toEqual({ enabled: false });

    vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 204 }));
    await deleteTrigger('t1', 3);
    expect(lastCall().init.method).toBe('DELETE');
    expect(new Headers(lastCall().init.headers).get('If-Match')).toBe('"3"');

    vi.mocked(fetch).mockResolvedValue(json({ id: 't1', revision: 4, secret: 's' }));
    await rotateTriggerSecret('t1', 3);
    expect(lastCall().url).toMatch(/\/api\/triggers\/t1\/rotate-secret$/);
    expect(lastCall().init.method).toBe('POST');
    expect(new Headers(lastCall().init.headers).get('If-Match')).toBe('"3"');
  });

  it('builds the webhook URL from the API base', () => {
    const trigger = { webhookPath: '/api/triggers/t1/webhook' } as Trigger;
    expect(webhookUrl(trigger)).toBe(`${clientConfig.api.url}/api/triggers/t1/webhook`);
    expect(webhookUrl({ webhookPath: null } as Trigger)).toBeNull();
  });

  it('builds an absolute webhook URL when the API base is relative', async () => {
    // What a production image is built with: `/api` normalises to an empty base.
    vi.stubEnv('NEXT_PUBLIC_SHIPIT_API_URL', '/api');
    vi.resetModules();
    try {
      const fresh = await import('./agents-api');
      const { clientConfig: built } = await import('./client-config');
      expect(built.api.url).toBe('');
      const trigger = { webhookPath: '/api/triggers/t1/webhook' } as Trigger;
      expect(fresh.webhookUrl(trigger)).toBe(`${window.location.origin}/api/triggers/t1/webhook`);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});
