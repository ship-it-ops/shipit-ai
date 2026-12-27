// Approvals (mounted /api/approvals). A run that wants to use a tool marked
// "ask" parks until a person decides. Anyone with agents:read may look at the
// list, narrowed to the agents they created unless they hold approvals:decide;
// deciding is for holders of approvals:decide (admins hold `*`) and for the
// person who created the run's agent.
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { hasCapability } from '@shipit-ai/shared';
import {
  ApprovalNotFoundError,
  ApprovalNotPendingError,
  type ApprovalStatus,
  type ApprovalStore,
} from '@shipit-ai/agents';
import { requireCapability } from '../middleware/require-auth.js';
import { blockingChecks } from '../services/ai/ai-status-service.js';
import type { RunEnqueuer } from './runs.js';

declare module 'fastify' {
  interface FastifyInstance {
    approvalStore?: ApprovalStore;
  }
}

const STATUSES: readonly ApprovalStatus[] = ['pending', 'approved', 'denied', 'expired'];
const MAX_REASON = 500;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const actorOf = (request: FastifyRequest): string => request.ctx.user.email;

function fail(reply: FastifyReply, status: number, code: string, message: string): FastifyReply {
  return reply.status(status).send({ error: { code, message } });
}

function invalid(reply: FastifyReply, path: string, message: string): FastifyReply {
  return reply.status(400).send({
    error: { code: 'VALIDATION_ERROR', message },
    issues: [{ path, code: 'INVALID', message }],
  });
}

const approvalsRoutes: FastifyPluginAsync = async (server) => {
  // Approvals are stored definitions and runs, so they need the database and
  // schema but not a live runner.
  async function ready(reply: FastifyReply): Promise<ApprovalStore | null> {
    const approvals = server.approvalStore;
    const status = server.aiStatus ? await server.aiStatus.status() : null;
    if (!approvals || !status || !status.definitionsAvailable) {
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
    return approvals;
  }

  server.get<{ Querystring: { status?: string; limit?: string; offset?: string } }>(
    '/',
    { preHandler: requireCapability('agents:read') },
    async (request, reply) => {
      const { status = 'pending', limit, offset } = request.query;
      if (!STATUSES.includes(status as ApprovalStatus)) {
        return invalid(reply, 'status', `status is one of ${STATUSES.join(', ')}.`);
      }
      const approvals = await ready(reply);
      if (!approvals) return reply;
      const decider = hasCapability(request.ctx, 'approvals:decide');
      return approvals.list({
        status: status as ApprovalStatus,
        ...(decider ? {} : { createdBy: actorOf(request) }),
        ...(limit !== undefined && Number.isInteger(Number(limit)) ? { limit: Number(limit) } : {}),
        ...(offset !== undefined && Number.isInteger(Number(offset))
          ? { offset: Number(offset) }
          : {}),
      });
    },
  );

  server.post<{ Params: { id: string }; Body: unknown }>(
    '/:id/decision',
    async (request, reply) => {
      const body =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : {};
      const { decision } = body;
      if (decision !== 'approve' && decision !== 'deny') {
        return invalid(reply, 'decision', "decision is 'approve' or 'deny'.");
      }
      let reason: string | undefined;
      if (body.reason !== undefined && body.reason !== null) {
        if (typeof body.reason !== 'string' || body.reason.trim().length > MAX_REASON) {
          return invalid(reply, 'reason', `reason is text of at most ${MAX_REASON} characters.`);
        }
        reason = body.reason.trim() || undefined;
      }
      const approvals = await ready(reply);
      if (!approvals) return reply;

      const { id } = request.params;
      const notFound = () => fail(reply, 404, 'NOT_FOUND', `Approval ${id} not found`);
      if (!UUID.test(id)) return notFound();
      const actor = actorOf(request);
      // Permission is checked before anything is written.
      const current = await approvals.get(id);
      if (!current) return notFound();
      if (!hasCapability(request.ctx, 'approvals:decide') && current.agentCreatedBy !== actor) {
        return fail(reply, 403, 'FORBIDDEN', 'You may not decide this approval.');
      }

      let result;
      try {
        result = await approvals.decide(id, { decision, actor, ...(reason ? { reason } : {}) });
      } catch (err) {
        if (err instanceof ApprovalNotFoundError) return notFound();
        if (err instanceof ApprovalNotPendingError) {
          return reply.status(409).send({
            error: { code: err.code, message: err.message },
            status: err.status,
          });
        }
        throw err;
      }

      if (result.resumed) {
        // The decision is already recorded, so a failure here is logged and the
        // answer stays 200 (the run is `queued` in the store either way).
        const queue: RunEnqueuer | undefined = server.runQueue;
        try {
          if (!queue) throw new Error('no run queue');
          await queue.enqueue(result.approval.runId);
        } catch (err) {
          request.log.error(
            { err: err instanceof Error ? err.message : 'unknown', runId: result.approval.runId },
            'approvals: could not queue the resumed run',
          );
        }
      }
      return { approval: result.approval };
    },
  );
};

export default approvalsRoutes;
