// The graph write tools, run by calling the API as the agent. The runner holds
// no graph write access of its own: each call carries a run token for its run,
// and the API records the change as the agent's.
import { GRAPH_WRITE_TOOLS, type RunTokens } from '@shipit-ai/agents';
import { parseWith, type RunnerTool, type ToolContext } from './runner-tool.js';

const DEFAULT_TIMEOUT_MS = 15_000;
const NOTHING_TO_REMOVE = 'There was nothing of this agent’s to remove.';

export interface GraphWriteToolsOptions {
  /** The api-server's base URL, e.g. http://api-server:3001. */
  apiUrl: string;
  tokens: RunTokens;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

interface Request {
  method: 'POST' | 'DELETE';
  path: string;
  body?: Record<string, unknown>;
}

const enc = encodeURIComponent;

const REQUESTS: Record<string, (input: Record<string, unknown>) => Request> = {
  'graph.set_property': (i) => ({
    method: 'POST',
    path: `/api/claims/${enc(String(i.entityId))}/${enc(String(i.propertyKey))}/manual`,
    body: { value: i.value, evidence: i.evidence },
  }),
  'graph.revert_property': (i) => ({
    method: 'DELETE',
    path: `/api/claims/${enc(String(i.entityId))}/${enc(String(i.propertyKey))}/manual`,
  }),
  'graph.add_relation': (i) => ({
    method: 'POST',
    path: '/api/relations',
    body: { from: i.from, to: i.to, type: i.type, properties: i.properties },
  }),
  'graph.remove_relation': (i) => ({
    method: 'DELETE',
    path: '/api/relations',
    body: { from: i.from, to: i.to, type: i.type },
  }),
};

export function graphWriteTools(opts: GraphWriteToolsOptions): RunnerTool[] {
  const send = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const base = opts.apiUrl.replace(/\/+$/, '');

  return GRAPH_WRITE_TOOLS.map(({ schema, ...descriptor }): RunnerTool => {
    const build = REQUESTS[descriptor.id]!;
    return {
      descriptor,
      parse: parseWith(schema),
      async execute(input, context: ToolContext) {
        const request = build(input);
        const headers: Record<string, string> = {
          authorization: `Bearer ${opts.tokens.mint(context.runId)}`,
        };
        if (request.body) headers['content-type'] = 'application/json';
        // A timer of our own, cleared when the call ends, rather than
        // AbortSignal.timeout: it is released early and fake timers drive it.
        const timer = new AbortController();
        const timeout = setTimeout(
          () =>
            timer.abort(new Error(`The API did not answer within ${timeoutMs / 1000} seconds.`)),
          timeoutMs,
        );
        try {
          const response = await send(`${base}${request.path}`, {
            method: request.method,
            headers,
            ...(request.body ? { body: JSON.stringify(request.body) } : {}),
            // The token goes to the configured API address and nowhere else.
            redirect: 'error',
            signal: AbortSignal.any([context.signal, timer.signal]),
          });
          if (response.status === 204) return { removed: false, message: NOTHING_TO_REMOVE };
          if (!response.ok) throw new Error(await refusal(response));
          return await response.json();
        } catch (err) {
          // The loop aborts with a plain string; the model and the audit row
          // need a sentence, and for a write, to know the change may have landed.
          if (err instanceof Error) throw err;
          throw new Error(stopped(err));
        } finally {
          clearTimeout(timeout);
        }
      },
    };
  });
}

function stopped(reason: unknown): string {
  const why =
    reason === 'lease_lost' ? 'the run’s lease was lost' : `the run was ${String(reason)}`;
  return `The call was stopped (${why}) before the API answered; the change may or may not have been made.`;
}

/** The API's own message, the rate limiter's, or the status when the body says nothing. */
async function refusal(response: Response): Promise<string> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const nested = record.error;
  if (nested && typeof nested === 'object') {
    const message = (nested as Record<string, unknown>).message;
    if (typeof message === 'string' && message) return message;
  }
  if (typeof record.message === 'string' && record.message) return record.message;
  return `The API answered ${response.status}.`;
}
