// Client for the agent platform's API: instance status, the model and tool
// catalogs, agent definitions (/api/agents), runs (/api/runs) and triggers
// (/api/triggers). Types mirror what api-server returns; see packages/agents and packages/api-server/src/routes.
import { fetchApi } from './api';
import { clientConfig } from './client-config';

const API_URL = clientConfig.api.url;

// ── Instance status and catalogs ─────────────────────────────────────────

export type AiCheckName = 'enabled' | 'database' | 'schema' | 'models' | 'runner' | 'key';

export interface AiCheck {
  name: AiCheckName;
  ok: boolean;
  /** Safe to show to any signed-in user. */
  detail: string;
  /** Does not decide `available`. */
  optional?: true;
}

export interface AiStatus {
  /** Every prerequisite for running an agent is in place. */
  available: boolean;
  /** Enough is in place to store and edit agent definitions. */
  definitionsAvailable: boolean;
  checks: AiCheck[];
}

export interface ModelInfo {
  key: string;
  label: string;
  family: string;
  contextWindow: number;
  tools: boolean;
}

export interface ModelCatalog {
  defaultModel: string;
  models: ModelInfo[];
}

export type ToolEffect = 'read' | 'write' | 'delete';

export interface ToolInfo {
  /** `<service>.<tool>`, e.g. `graph.find_owners`. */
  id: string;
  service: string;
  effect: ToolEffect;
  description: string;
  source: 'builtin' | 'connection' | 'agent';
}

// ── Agents ───────────────────────────────────────────────────────────────

export type GrantPolicy = 'off' | 'allow' | 'ask';

export interface ServiceGrants {
  read: GrantPolicy;
  write: GrantPolicy;
  /** Delete is never allowed outright: off, or ask first. */
  delete: 'off' | 'ask';
}

export interface AgentLimits {
  maxSteps: number;
  maxTokens: number;
  timeoutSeconds: number;
  dailyTokens: number;
}

export interface AgentDefinition {
  instructions: string;
  model: string;
  effort?: string;
  limits: AgentLimits;
  grants: {
    services: Record<string, ServiceGrants>;
    tools: Record<string, GrantPolicy>;
  };
  output: { schema: Record<string, unknown> | null };
}

export interface Agent {
  id: string;
  slug: string;
  name: string;
  description: string;
  ownerTeamId: string | null;
  enabled: boolean;
  builtin: boolean;
  draftDefinition: AgentDefinition;
  publishedVersion: number | null;
  /** Increments on every write; sent back as If-Match. */
  revision: number;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

export interface AgentVersion {
  agentId: string;
  version: number;
  definition: AgentDefinition;
  note: string;
  createdBy: string;
  createdAt: string;
}

export interface Page<T> {
  items: T[];
  total: number;
}

export interface CreateAgentInput {
  slug: string;
  name: string;
  description?: string;
  definition: AgentDefinition;
}

export interface UpdateAgentPatch {
  name?: string;
  description?: string;
  enabled?: boolean;
  definition?: AgentDefinition;
}

// ── Runs ─────────────────────────────────────────────────────────────────

export type RunStatus =
  | 'queued'
  | 'running'
  | 'waiting_approval'
  | 'waiting_input'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

export const TERMINAL_RUN_STATUSES: ReadonlySet<RunStatus> = new Set([
  'succeeded',
  'failed',
  'cancelled',
]);

export type RunErrorCode =
  | 'BUDGET_EXCEEDED'
  | 'STEP_LIMIT'
  | 'TIMEOUT'
  | 'CONTEXT_EXCEEDED'
  | 'MODEL_REFUSED'
  | 'MODEL_ERROR'
  | 'DAILY_LIMIT'
  | 'INTERNAL';

export interface Run {
  id: string;
  agentId: string;
  /** The published version it ran; null for a draft run. */
  agentVersion: number | null;
  definition: AgentDefinition;
  triggerKind: string;
  triggeredBy: string;
  /** The trigger that started it; null for a run by hand or by API. */
  triggerId: string | null;
  /** The run a `run_completed` trigger started it after. */
  sourceRunId: string | null;
  /** How many runs led to it through such triggers; 0 for the first. */
  chainDepth: number;
  mode: 'task' | 'chat';
  status: RunStatus;
  input: unknown;
  output: unknown;
  error: { code: RunErrorCode; message: string } | null;
  inputTokens: number;
  outputTokens: number;
  steps: number;
  cancelRequested: boolean;
  warnings: string[];
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
  /** Set when the caller may see the run but not its content. */
  contentHidden?: boolean;
}

// One transcript message, as the model layer stored it (the AI SDK's message
// shape). Tool names here are the model-facing ones, e.g. `graph__find_owners`.
export interface TextPart {
  type: 'text';
  text: string;
}
export interface ReasoningPart {
  type: 'reasoning';
  text: string;
}
export interface ToolCallPart {
  type: 'tool-call';
  toolCallId: string;
  toolName: string;
  input: unknown;
}
export interface ToolResultPart {
  type: 'tool-result';
  toolCallId: string;
  toolName: string;
  output: { type: string; value?: unknown };
}
export type TranscriptPart = TextPart | ReasoningPart | ToolCallPart | ToolResultPart;

export interface TranscriptMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | TranscriptPart[];
  providerOptions?: Record<string, unknown>;
}

export interface RunMessage {
  runId: string;
  seq: number;
  role: TranscriptMessage['role'];
  content: TranscriptMessage;
  createdAt: string;
}

export type ToolCallStatus =
  'pending' | 'executing' | 'succeeded' | 'failed' | 'denied' | 'expired' | 'outcome_unknown';

export interface ToolCall {
  id: string;
  runId: string;
  /** Matches `toolCallId` in the transcript. */
  callId: string;
  messageSeq: number;
  toolId: string;
  /** Null for a call to a tool that does not exist. */
  service: string | null;
  effect: ToolEffect | null;
  policy: GrantPolicy;
  decision: 'allow' | 'ask' | 'deny';
  status: ToolCallStatus;
  input: unknown;
  output: unknown;
  outputTruncated: boolean;
  error: unknown;
  /** The approval a pending call waits on. */
  approvalId: string | null;
  /** The decision on a call that asked a person; null for a call that did not ask. */
  approval: ToolCallApproval | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface ToolCallApproval {
  status: ApprovalStatus;
  decidedBy: string | null;
  decidedAt: string | null;
  reason: string | null;
}

export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired';

/** A tool call that waits for a person, with the agent and call it is about. */
export interface Approval {
  id: string;
  runId: string;
  toolCallId: string;
  summary: string;
  inputHash: string;
  status: ApprovalStatus;
  requestedAt: string;
  expiresAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  reason: string | null;
  agentId: string;
  agentName: string;
  agentCreatedBy: string;
  toolId: string;
  service: string | null;
  effect: ToolEffect | null;
  input: unknown;
}

export interface StartRunInput {
  /** Text is the user speaking; an object is passed to the agent as data. */
  input: string | Record<string, unknown>;
  mode?: 'task' | 'chat';
  /** Run the unpublished draft (needs agents:write). */
  draft?: boolean;
}

// ── Triggers ─────────────────────────────────────────────────────────────

export type TriggerKind = 'schedule' | 'webhook' | 'run_completed';

export type WritePolicy = 'as_granted' | 'always_ask';

export interface TriggerFiring {
  triggerId: string;
  dedupeKey: string;
  runId: string | null;
  outcome: 'started' | 'rate_limited' | 'loop_blocked' | 'skipped';
  detail: string;
  firedAt: string;
}

export interface Trigger {
  id: string;
  targetId: string;
  kind: TriggerKind;
  config: Record<string, unknown>;
  inputTemplate: string | null;
  writePolicy: WritePolicy;
  enabled: boolean;
  hasSecret: boolean;
  revision: number;
  webhookPath: string | null;
  /** In the list only. */
  lastFiring?: TriggerFiring | null;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface TriggerInput {
  kind: TriggerKind;
  config: Record<string, unknown>;
  inputTemplate?: string | null;
  writePolicy?: WritePolicy;
  enabled?: boolean;
}

// ── Errors ───────────────────────────────────────────────────────────────

export interface ApiIssue {
  path: string;
  code: string;
  message: string;
}

/**
 * Every non-2xx answer. `code` is the server's error code (`VERSION_CONFLICT`,
 * `VALIDATION_ERROR`, `AI_UNAVAILABLE`, …) or `HTTP_<status>` when the body
 * was not the API's error shape.
 */
export class AgentApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly issues?: ApiIssue[];
  /** On VERSION_CONFLICT: the revision the server holds now. */
  readonly serverRevision?: number;
  /** On AI_UNAVAILABLE: the prerequisites that are failing. */
  readonly checks?: AiCheck[];

  constructor(
    message: string,
    init: {
      status: number;
      code: string;
      issues?: ApiIssue[];
      serverRevision?: number;
      checks?: AiCheck[];
    },
  ) {
    super(message);
    this.name = 'AgentApiError';
    this.status = init.status;
    this.code = init.code;
    this.issues = init.issues;
    this.serverRevision = init.serverRevision;
    this.checks = init.checks;
  }
}

async function toError(res: Response): Promise<AgentApiError> {
  const body = (await res.json().catch(() => null)) as {
    error?: { code?: string; message?: string };
    issues?: ApiIssue[];
    serverRevision?: number;
    checks?: AiCheck[];
  } | null;
  return new AgentApiError(body?.error?.message ?? `Request failed (${res.status}).`, {
    status: res.status,
    code: body?.error?.code ?? `HTTP_${res.status}`,
    issues: body?.issues,
    serverRevision: body?.serverRevision,
    checks: body?.checks,
  });
}

async function request<T>(
  path: string,
  init: { method?: string; body?: unknown; ifMatch?: number } = {},
): Promise<T> {
  const headers: Record<string, string> = {};
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  if (init.ifMatch !== undefined) headers['If-Match'] = `"${init.ifMatch}"`;
  const res = await fetchApi(`${API_URL}${path}`, {
    method: init.method ?? 'GET',
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  if (!res.ok) throw await toError(res);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

function query(params: Record<string, string | number | boolean | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

// ── Calls ────────────────────────────────────────────────────────────────

export const fetchAiStatus = () => request<AiStatus>('/api/ai/status');

export const fetchModels = () => request<ModelCatalog>('/api/ai/models');

export const fetchTools = () => request<{ tools: ToolInfo[] }>('/api/tools');

/** Without a limit the server answers with its first 50; it gives at most 200. */
export const listAgents = (opts: { includeArchived?: boolean; limit?: number } = {}) =>
  request<Page<Agent>>(
    `/api/agents${query({ includeArchived: opts.includeArchived, limit: opts.limit })}`,
  );

export const getAgent = (id: string) => request<Agent>(`/api/agents/${encodeURIComponent(id)}`);

export const listAgentVersions = (id: string) =>
  request<{ items: AgentVersion[] }>(`/api/agents/${encodeURIComponent(id)}/versions`);

export const createAgent = (input: CreateAgentInput) =>
  request<Agent>('/api/agents', { method: 'POST', body: input });

export const updateAgent = (id: string, revision: number, patch: UpdateAgentPatch) =>
  request<Agent>(`/api/agents/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: patch,
    ifMatch: revision,
  });

export const publishAgent = (id: string, revision: number, note?: string) =>
  request<{ agent: Agent; version: AgentVersion }>(
    `/api/agents/${encodeURIComponent(id)}/publish`,
    { method: 'POST', body: note === undefined ? {} : { note }, ifMatch: revision },
  );

export const archiveAgent = (id: string, revision: number) =>
  request<void>(`/api/agents/${encodeURIComponent(id)}`, { method: 'DELETE', ifMatch: revision });

export const startRun = (agentId: string, input: StartRunInput) =>
  request<Run>(`/api/agents/${encodeURIComponent(agentId)}/runs`, { method: 'POST', body: input });

export const listRuns = (
  opts: { agentId?: string; status?: RunStatus; limit?: number; offset?: number } = {},
) => request<Page<Run>>(`/api/runs${query(opts)}`);

export const getRun = (id: string) => request<Run>(`/api/runs/${encodeURIComponent(id)}`);

export const getRunMessages = (id: string, afterSeq?: number) =>
  request<{ messages: RunMessage[]; toolCalls: ToolCall[] }>(
    `/api/runs/${encodeURIComponent(id)}/messages${query({ afterSeq })}`,
  );

export const sendRunMessage = (id: string, text: string) =>
  request<Run>(`/api/runs/${encodeURIComponent(id)}/messages`, {
    method: 'POST',
    body: { text },
  });

export const cancelRun = (id: string) =>
  request<Run>(`/api/runs/${encodeURIComponent(id)}/cancel`, { method: 'POST' });

export const listApprovals = (
  opts: { status?: ApprovalStatus; limit?: number; offset?: number } = {},
) => request<Page<Approval>>(`/api/approvals${query(opts)}`);

export const decideApproval = (id: string, decision: 'approve' | 'deny', reason?: string) =>
  request<{ approval: Approval }>(`/api/approvals/${encodeURIComponent(id)}/decision`, {
    method: 'POST',
    body: reason === undefined ? { decision } : { decision, reason },
  });

/** The live stream's URL; see run-stream.ts. */
export const runStreamUrl = (id: string) => `${API_URL}/api/runs/${encodeURIComponent(id)}/stream`;

export const listTriggers = (targetId: string) =>
  request<{ items: Trigger[] }>(`/api/triggers${query({ targetId })}`);

/** The answer for a webhook trigger carries its secret, which is not readable again. */
export const createTrigger = (targetId: string, input: TriggerInput) =>
  request<Trigger & { secret?: string }>('/api/triggers', {
    method: 'POST',
    body: { targetId, ...input },
  });

export const updateTrigger = (
  id: string,
  revision: number,
  patch: Partial<Omit<TriggerInput, 'kind'>>,
) =>
  request<Trigger>(`/api/triggers/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: patch,
    ifMatch: revision,
  });

export const deleteTrigger = (id: string, revision: number) =>
  request<void>(`/api/triggers/${encodeURIComponent(id)}`, { method: 'DELETE', ifMatch: revision });

export const rotateTriggerSecret = (id: string, revision: number) =>
  request<Trigger & { secret: string }>(`/api/triggers/${encodeURIComponent(id)}/rotate-secret`, {
    method: 'POST',
    ifMatch: revision,
  });

/**
 * Where a sender delivers, as an absolute URL; null for a trigger that is not a webhook.
 * A production build's API base is relative (same origin), so it resolves against the page.
 */
export const webhookUrl = (trigger: Trigger) =>
  trigger.webhookPath === null
    ? null
    : new URL(`${API_URL}${trigger.webhookPath}`, window.location.origin).toString();
