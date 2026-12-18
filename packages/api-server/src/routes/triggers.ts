// Trigger definitions (mounted /api/triggers): what starts an agent without a
// person. Admin only. Nothing here fires a trigger; the public webhook route
// lives in its own plugin.
//
// Same house style and ETag rule as routes/agents.ts. A webhook secret is in
// the answer that creates or replaces it and nowhere else.
import { randomBytes } from 'node:crypto';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import {
  TriggerNotFoundError,
  TriggerVersionConflictError,
  parseTriggerDraft,
  type AgentRecord,
  type AgentStore,
  type RunCompletedConfig,
  type SecretBox,
  type TriggerDraft,
  type TriggerFirer,
  type TriggerRecord,
  type TriggerStore,
  type UpdateTriggerPatch,
} from '@shipit-ai/agents';
import { requireCapability } from '../middleware/require-auth.js';
import { blockingChecks, type AiCheck } from '../services/ai/ai-status-service.js';
import { parseIfMatch } from './agents.js';

declare module 'fastify' {
  interface FastifyInstance {
    triggerStore?: TriggerStore;
    triggerFirer?: TriggerFirer;
    secretBox?: SecretBox;
    /** Tells the runner that schedule triggers changed. Best-effort. */
    notifyTriggersChanged?: () => void;
  }
}

const SECRET_BYTES = 32;

// Stated here for a server whose status carries no `key` check.
export const NO_KEY: AiCheck = {
  name: 'key',
  ok: false,
  detail:
    'SHIPIT_AGENT_PLATFORM_KEY is not set, or is not 32 bytes of base64. Webhook triggers need it.',
  optional: true,
};

type Body = Record<string, unknown>;

const actorOf = (request: FastifyRequest): string => request.ctx.user.email;

const asObject = (body: unknown): Body | null =>
  body !== null && typeof body === 'object' && !Array.isArray(body) ? (body as Body) : null;

function view<T extends TriggerRecord>(trigger: T): T & { webhookPath: string | null } {
  return {
    ...trigger,
    webhookPath: trigger.kind === 'webhook' ? `/api/triggers/${trigger.id}/webhook` : null,
  };
}

function setEtag(reply: FastifyReply, trigger: TriggerRecord): void {
  reply.header('ETag', `"${trigger.revision}"`);
}

function invalid(reply: FastifyReply, path: string, message: string): FastifyReply {
  return invalidIssues(reply, [{ path, code: 'INVALID', message }]);
}

function invalidIssues(
  reply: FastifyReply,
  issues: Array<{ path: string; code: string; message: string }>,
): FastifyReply {
  return reply.status(400).send({
    error: { code: 'VALIDATION_ERROR', message: issues[0]?.message ?? 'Invalid request.' },
    issues,
  });
}

const badBody = (reply: FastifyReply) => invalid(reply, '', 'A JSON object is required.');

const badIfMatch = (reply: FastifyReply) =>
  invalid(reply, 'If-Match', 'If-Match must be the trigger revision, e.g. "3".');

function replyForStoreError(
  request: FastifyRequest,
  reply: FastifyReply,
  err: unknown,
): FastifyReply {
  if (err instanceof TriggerNotFoundError) {
    return reply.status(404).send({ error: { code: 'NOT_FOUND', message: err.message } });
  }
  if (err instanceof TriggerVersionConflictError) {
    return reply.status(409).send({
      error: { code: 'VERSION_CONFLICT', message: err.message },
      serverRevision: err.serverRevision,
    });
  }
  request.log.error({ err }, 'triggers: store error');
  return reply.status(503).send({
    error: { code: 'AI_UNAVAILABLE', message: 'The trigger store is not reachable right now.' },
    checks: [{ name: 'database', ok: false, detail: 'The database is not reachable.' }],
  });
}

const triggersRoutes: FastifyPluginAsync = async (server) => {
  const admin = { preHandler: requireCapability('agents:write') };

  async function ready(
    reply: FastifyReply,
  ): Promise<{ triggers: TriggerStore; agents: AgentStore } | null> {
    const triggers = server.triggerStore;
    const agents = server.agentStore;
    const status = server.aiStatus ? await server.aiStatus.status() : null;
    if (!triggers || !agents || !status || !status.definitionsAvailable) {
      reply.status(503).send({
        error: {
          code: 'AI_UNAVAILABLE',
          message: 'Agent features are not available on this server.',
        },
        checks: status
          ? blockingChecks(status)
          : [
              {
                name: 'enabled',
                ok: false,
                detail: 'Agent features are not set up on this server.',
              },
            ],
      });
      return null;
    }
    return { triggers, agents };
  }

  // A new webhook secret and its sealed form. Replies and returns null without a key.
  async function newSecret(
    reply: FastifyReply,
  ): Promise<{ secret: string; secretEnc: Buffer } | null> {
    const box = server.secretBox;
    if (!box) {
      const status = await server.aiStatus?.status();
      reply.status(503).send({
        error: {
          code: 'AI_UNAVAILABLE',
          message: 'Webhook triggers are not available on this server.',
        },
        checks: [status?.checks.find((c) => c.name === 'key') ?? NO_KEY],
      });
      return null;
    }
    const secret = randomBytes(SECRET_BYTES).toString('base64url');
    return { secret, secretEnc: box.seal(secret) };
  }

  const liveAgent = async (agents: AgentStore, id: string): Promise<AgentRecord | null> => {
    const agent = await agents.get(id);
    return agent && !agent.archivedAt ? agent : null;
  };

  const noSuchAgent = (reply: FastifyReply, id: string) =>
    reply.status(404).send({ error: { code: 'NOT_FOUND', message: `Agent ${id} not found` } });

  // The checks on a parsed trigger that need the database. Returns the trigger
  // with the source's canonical id, or null after replying.
  async function checkSource(
    reply: FastifyReply,
    agents: AgentStore,
    targetId: string,
    trigger: TriggerDraft,
  ): Promise<TriggerDraft | null> {
    if (trigger.kind !== 'run_completed') return trigger;
    const config = trigger.config as RunCompletedConfig;
    const source = await liveAgent(agents, config.sourceId);
    if (!source) {
      invalid(reply, 'config.sourceId', 'There is no such agent.');
      return null;
    }
    // The ids as the database spells them: a request may use either letter case.
    if (source.id === targetId) {
      invalid(reply, 'config.sourceId', 'An agent cannot be triggered by its own runs.');
      return null;
    }
    return { ...trigger, config: { ...config, sourceId: source.id } };
  }

  function notifyIfSchedule(trigger: TriggerRecord): void {
    if (trigger.kind === 'schedule') server.notifyTriggersChanged?.();
  }

  server.get<{ Querystring: { targetId?: unknown } }>('/', admin, async (request, reply) => {
    const ctx = await ready(reply);
    if (!ctx) return reply;
    const { targetId } = request.query;
    if (typeof targetId !== 'string' || targetId === '') {
      return invalid(reply, 'targetId', 'targetId is required.');
    }
    try {
      return { items: (await ctx.triggers.listForTarget(targetId)).map(view) };
    } catch (err) {
      return replyForStoreError(request, reply, err);
    }
  });

  server.get<{ Params: { id: string } }>('/:id', admin, async (request, reply) => {
    const ctx = await ready(reply);
    if (!ctx) return reply;
    try {
      const trigger = await ctx.triggers.get(request.params.id);
      if (!trigger) throw new TriggerNotFoundError(request.params.id);
      setEtag(reply, trigger);
      return view(trigger);
    } catch (err) {
      return replyForStoreError(request, reply, err);
    }
  });

  server.post<{ Body: unknown }>('/', admin, async (request, reply) => {
    const ctx = await ready(reply);
    if (!ctx) return reply;
    const body = asObject(request.body);
    if (!body) return badBody(reply);
    const { targetId, ...draft } = body;
    if (typeof targetId !== 'string') return invalid(reply, 'targetId', 'targetId is required.');
    const parsed = parseTriggerDraft(draft);
    if (!parsed.ok) return invalidIssues(reply, parsed.issues);
    try {
      const target = await liveAgent(ctx.agents, targetId);
      if (!target) return noSuchAgent(reply, targetId);
      const trigger = await checkSource(reply, ctx.agents, target.id, parsed.trigger);
      if (!trigger) return reply;
      let sealed: { secret: string; secretEnc: Buffer } | null = null;
      if (trigger.kind === 'webhook') {
        sealed = await newSecret(reply);
        if (!sealed) return reply;
      }
      const created = await ctx.triggers.create({
        targetId: target.id,
        trigger,
        secretEnc: sealed?.secretEnc ?? null,
        actor: actorOf(request),
      });
      notifyIfSchedule(created);
      setEtag(reply, created);
      return reply
        .status(201)
        .send({ ...view(created), ...(sealed ? { secret: sealed.secret } : {}) });
    } catch (err) {
      return replyForStoreError(request, reply, err);
    }
  });

  server.put<{ Params: { id: string }; Body: unknown }>('/:id', admin, async (request, reply) => {
    const ctx = await ready(reply);
    if (!ctx) return reply;
    const expected = parseIfMatch(request.headers['if-match']);
    if (expected === null) return badIfMatch(reply);
    const body = asObject(request.body);
    if (!body) return badBody(reply);
    // The parser would take a kind; any other key it does not know it names itself.
    if ('kind' in body) return invalid(reply, 'kind', 'The kind of a trigger cannot change.');
    try {
      const stored = await ctx.triggers.get(request.params.id);
      if (!stored) throw new TriggerNotFoundError(request.params.id);
      // The stored trigger with the patch laid over it, parsed for the stored kind.
      const parsed = parseTriggerDraft({
        kind: stored.kind,
        config: stored.config,
        inputTemplate: stored.inputTemplate,
        writePolicy: stored.writePolicy,
        enabled: stored.enabled,
        ...body,
      });
      if (!parsed.ok) return invalidIssues(reply, parsed.issues);
      // Turning a trigger off must work even when its agent has been archived.
      if (parsed.trigger.enabled && !(await liveAgent(ctx.agents, stored.targetId))) {
        return noSuchAgent(reply, stored.targetId);
      }
      // Only a new config has its source looked up: a trigger whose source has
      // since been archived must still be possible to turn off or edit.
      const trigger =
        'config' in body
          ? await checkSource(reply, ctx.agents, stored.targetId, parsed.trigger)
          : parsed.trigger;
      if (!trigger) return reply;
      // Only what the request names: writing the rest back from the read above
      // would undo a change made since, such as the trigger being turned off.
      const patch: UpdateTriggerPatch = {
        ...('config' in body && { config: trigger.config }),
        ...('inputTemplate' in body && { inputTemplate: trigger.inputTemplate }),
        ...('writePolicy' in body && { writePolicy: trigger.writePolicy }),
        ...('enabled' in body && { enabled: trigger.enabled }),
      };
      const updated = await ctx.triggers.update(stored.id, expected, patch, actorOf(request));
      notifyIfSchedule(updated);
      setEtag(reply, updated);
      return view(updated);
    } catch (err) {
      return replyForStoreError(request, reply, err);
    }
  });

  server.delete<{ Params: { id: string } }>('/:id', admin, async (request, reply) => {
    const ctx = await ready(reply);
    if (!ctx) return reply;
    const expected = parseIfMatch(request.headers['if-match']);
    if (expected === null) return badIfMatch(reply);
    try {
      const stored = await ctx.triggers.get(request.params.id);
      if (!stored) throw new TriggerNotFoundError(request.params.id);
      await ctx.triggers.delete(stored.id, expected);
      notifyIfSchedule(stored);
      return reply.status(204).send();
    } catch (err) {
      return replyForStoreError(request, reply, err);
    }
  });

  server.post<{ Params: { id: string } }>('/:id/rotate-secret', admin, async (request, reply) => {
    const ctx = await ready(reply);
    if (!ctx) return reply;
    const expected = parseIfMatch(request.headers['if-match']);
    if (expected === null) return badIfMatch(reply);
    try {
      const stored = await ctx.triggers.get(request.params.id);
      if (!stored) throw new TriggerNotFoundError(request.params.id);
      // Before the write: only a webhook row may hold a secret.
      if (stored.kind !== 'webhook') {
        return reply.status(409).send({
          error: { code: 'NOT_A_WEBHOOK', message: 'Only a webhook trigger has a secret.' },
        });
      }
      const sealed = await newSecret(reply);
      if (!sealed) return reply;
      const updated = await ctx.triggers.setSecret(
        stored.id,
        expected,
        sealed.secretEnc,
        actorOf(request),
      );
      setEtag(reply, updated);
      return { ...view(updated), secret: sealed.secret };
    } catch (err) {
      return replyForStoreError(request, reply, err);
    }
  });
};

export default triggersRoutes;
