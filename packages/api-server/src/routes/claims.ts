// Phase 2: Claim Explorer routes.
// GET  /api/claims/:entityId                       -> all property claims + resolved winner
// POST /api/claims/:entityId/:propertyKey/verify   -> user-verify a field value
// GET  /api/claims/review-queue                    -> verified fields contradicted by re-sync
// POST /api/claims/review/resolve                  -> accept/reject a queued re-review
// GET  /api/conflicts                              -> entities with active property conflicts
// Write paths capture the acting user (Phase 3 RBAC will gate them).
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { ClaimService } from '../services/claim-service.js';
import { VerificationService } from '../services/verification-service.js';
import {
  type ManualEditService,
  ManualEditValidationError,
  ManualEditNotFoundError,
} from '../services/manual-edit-service.js';
import {
  type RelationEditService,
  RelationEditValidationError,
  RelationEditNotFoundError,
  RelationEditConflictError,
} from '../services/relation-edit-service.js';
import { requireCapability } from '../middleware/require-auth.js';
import type { Neo4jService } from '../services/neo4j-service.js';
import type { SchemaService } from '../services/schema-service.js';

declare module 'fastify' {
  interface FastifyInstance {
    neo4jService: Neo4jService;
    schemaService: SchemaService;
    // Manual-edit write path (claims v1a). Decorated in server.ts only when a
    // neo4jService is wired (same gate the claims routes register behind).
    manualEditService?: ManualEditService;
    // Manual RELATIONS write path (v1b). Same wiring gate as manualEditService.
    relationEditService?: RelationEditService;
  }
}

// Audit actor = the authenticated principal, never a client-supplied value.
// `request.ctx` is populated by require-auth for every request (the resolution
// ladder there falls back to a synthesized dev/system principal when auth is
// disabled), so `ctx.user.email` is always the real acting identity. Trusting a
// `?actor=` query param here would let any caller forge VerificationEvent.actor.
export function actorOf(request: { ctx: { user: { email: string } } }): string {
  return request.ctx.user.email;
}

/**
 * Who is editing: a person (`manual:<email>`) or an agent (`agent:<agentId>`,
 * own edges only). The agent's principal id is `agent:<agentId>`.
 */
export function editorOf(request: FastifyRequest): {
  actor: string;
  source: string;
  runId: string | null;
  ownEdgesOnly: boolean;
} {
  const user = request.ctx.user;
  if (user.provider === 'agent') {
    return { actor: user.id, source: user.id, runId: user.runId ?? null, ownEdgesOnly: true };
  }
  return {
    actor: user.email,
    source: `manual:${user.email}`,
    runId: null,
    ownEdgesOnly: false,
  };
}

/** A query parameter's value, trimmed; null when the parameter was given more than once. */
function singleQueryValue(value: string | string[] | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  return typeof value === 'string' ? value.trim() : null;
}

// Per-route rate limits on top of the global limiter (server.ts). CodeQL's
// js/missing-rate-limiting heuristic flags authorization handlers that lack a
// route-local limiter; these also write/read the graph and shouldn't be
// hammerable. Mutating routes get a tighter bound than reads.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WRITE_RATE_LIMIT = { rateLimit: { max: 30, timeWindow: '1 minute' } };
const READ_RATE_LIMIT = { rateLimit: { max: 120, timeWindow: '1 minute' } };

// Manual-write routes are keyed per-PRINCIPAL, not per-IP: many humans behind
// one office NAT/VPN share an egress IP, so IP-keying would let one user starve
// the whole office's edit budget. The keyGenerator resolves the stable
// principal id (`token:<id>` for MCP tokens, the IdP subject for humans,
// `anonymous` for the unauthenticated — though those are 403'd by
// requireCapability before they ever reach a write). Humans get a generous
// budget; token principals get a tighter one (automation shouldn't author
// manual claims at human speed, and a leaked token is blast-radius-bounded).
const MANUAL_WRITE_HUMAN_MAX = 60;
const MANUAL_WRITE_TOKEN_MAX = 20;

export function manualWriteRateKey(request: FastifyRequest): string {
  const id = request.ctx.user.id;
  // `anonymous` and empty ids fall back to IP so a misconfigured open
  // deployment still can't be hammered limitlessly on this route.
  if (!id || id === 'anonymous') return request.ip;
  return id;
}

// Automation (an MCP token or an agent) gets the tighter budget.
export function manualWriteRateMax(request: FastifyRequest): number {
  const provider = request.ctx.user.provider;
  return provider === 'mcp-token' || provider === 'agent'
    ? MANUAL_WRITE_TOKEN_MAX
    : MANUAL_WRITE_HUMAN_MAX;
}

const MANUAL_WRITE_RATE_LIMIT = {
  rateLimit: {
    max: manualWriteRateMax,
    timeWindow: '1 minute',
    keyGenerator: manualWriteRateKey,
    // Counted once require-auth (a global preHandler) has set request.ctx: at
    // the plugin's default onRequest every request would still be the system
    // context and share one budget.
    hook: 'preHandler' as const,
  },
};

/**
 * The per-address count of the manual-write routes, run at `onRequest`, before sign-in
 * is checked, so every request counts, signed in or not. A route with a limiter of its
 * own (MANUAL_WRITE_RATE_LIMIT, per principal) does not get the global per-address
 * limiter, so this hook counts each request against the same per-address budget the
 * global limiter keeps for every other route. It is applied here rather than as a
 * second limiter hook because the rate-limit plugin runs one of its own hooks per
 * request.
 */
function perAddressLimit(
  server: FastifyInstance,
): (request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | void> {
  const check = server.createRateLimit();
  return async (request, reply) => {
    const limit = await check(request);
    if (limit.isAllowed || !limit.isExceeded) return undefined;
    reply.header('retry-after', limit.ttlInSeconds);
    return reply.status(429).send({
      error: {
        code: 'TOO_MANY_REQUESTS',
        message: `Rate limit exceeded, retry in ${limit.ttlInSeconds} seconds.`,
      },
    });
  };
}

// Map a ManualEditService error to its HTTP response per the T2 contract:
//   ManualEditValidationError (INVALID_VALUE_TYPE) → 400
//   ManualEditNotFoundError   (ENTITY_NOT_FOUND)   → 404
// NO_MANUAL_CLAIM (idempotent 204) is handled at the call site before this.
// Anything else is unexpected → rethrow to the global error handler (500).
function replyForManualEditError(reply: FastifyReply, e: unknown): FastifyReply {
  if (e instanceof ManualEditValidationError) {
    return reply.status(400).send({ error: { code: e.code, message: e.message } });
  }
  if (e instanceof ManualEditNotFoundError && e.code === 'ENTITY_NOT_FOUND') {
    return reply.status(404).send({ error: { code: e.code, message: e.message } });
  }
  throw e;
}

// Kill-switch preHandler for the manual-write routes. Default ON; flip
// accessControl.manualWrite.enabled to false for an instant rollback that 403s
// writes (FEATURE_DISABLED) while leaving read paths untouched. Module-scoped so
// the claim AND relation write routes share one authority.
const requireManualWriteEnabled = async (
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<FastifyReply | void> => {
  if (request.server.config?.accessControl.manualWrite.enabled === false) {
    return reply.status(403).send({
      error: {
        code: 'FEATURE_DISABLED',
        message: 'Manual editing is disabled on this deployment.',
      },
    });
  }
  return undefined;
};

// Every manual-write route shares the same gate ladder: the per-address count
// (onRequest) → requireAuth (global preHandler) → graph:write capability →
// kill-switch → the per-principal manual-write rate limit. The owning service is decorated only when Neo4j is wired (same gate
// these plugins register behind), so each plugin's 503 guard is defensive.
// A new list for each route: the rate-limit plugin appends that route's own
// limiter to the list, and a shared list would hand every route the first
// route's limiter.
const manualWriteGate = () => [requireCapability('graph:write'), requireManualWriteEnabled];

const claimsRoutes: FastifyPluginAsync = async (server) => {
  const service = new ClaimService(server.neo4jService, server.schemaService);
  const verification = new VerificationService(server.neo4jService);
  const addressLimit = perAddressLimit(server);

  const requireManualEditService = (reply: FastifyReply): ManualEditService | null => {
    if (!server.manualEditService) {
      reply.status(503).send({
        error: {
          code: 'MANUAL_EDIT_DISABLED',
          message: 'Manual editing is not wired on this deployment.',
        },
      });
      return null;
    }
    return server.manualEditService;
  };

  // Static routes registered before the `/:entityId` param route so they win.
  server.get<{ Querystring: { limit?: string } }>(
    '/review-queue',
    { config: READ_RATE_LIMIT },
    async (request) => {
      const limit = request.query.limit ? Math.min(Number(request.query.limit), 500) : 100;
      return verification.listReviewQueue(limit);
    },
  );

  server.post<{
    Body: { entityId: string; propertyKey: string; action: 'accept' | 'reject' };
  }>('/review/resolve', { config: WRITE_RATE_LIMIT }, async (request, reply) => {
    // Review decisions are a person's, like verification.
    if (request.ctx.user.provider === 'agent') {
      return reply.status(403).send({
        error: { code: 'FORBIDDEN', message: 'Review decisions are made by a person.' },
      });
    }
    const { entityId, propertyKey, action } = request.body;
    if (action !== 'accept' && action !== 'reject') {
      return reply.status(400).send({
        error: { code: 'INVALID_ACTION', message: 'action must be accept or reject' },
      });
    }
    try {
      return await verification.resolveReview(entityId, propertyKey, action, actorOf(request));
    } catch (e) {
      return reply.status(400).send({
        error: { code: 'INVALID_STATE', message: (e as Error).message },
      });
    }
  });

  server.post<{
    Params: { entityId: string; propertyKey: string };
    Body: { value: unknown; evidence?: string | null };
  }>('/:entityId/:propertyKey/verify', { config: WRITE_RATE_LIMIT }, async (request, reply) => {
    // Verification is a person's confirmation of a value; an agent's edits are
    // its own claims and never stand in for one.
    if (request.ctx.user.provider === 'agent') {
      return reply.status(403).send({
        error: { code: 'FORBIDDEN', message: 'Verification is done by a person.' },
      });
    }
    const entityId = decodeURIComponent(request.params.entityId);
    const propertyKey = decodeURIComponent(request.params.propertyKey);
    try {
      return await verification.verify(
        entityId,
        propertyKey,
        request.body?.value,
        actorOf(request),
        request.body?.evidence ?? null,
      );
    } catch (e) {
      return reply.status(404).send({
        error: { code: 'NOT_FOUND', message: (e as Error).message },
      });
    }
  });

  // Manual-edit write path (claims v1a). Author/replace a `manual:<actor>`
  // claim that overrides the resolved value and survives connector re-syncs.
  // Gated: requireAuth → graph:write → kill-switch; principal-keyed rate limit.
  server.post<{
    Params: { entityId: string; propertyKey: string };
    Body: { value: unknown; evidence?: string | null };
  }>(
    '/:entityId/:propertyKey/manual',
    { config: MANUAL_WRITE_RATE_LIMIT, onRequest: addressLimit, preHandler: manualWriteGate() },
    async (request, reply) => {
      const svc = requireManualEditService(reply);
      if (!svc) return reply;
      const entityId = decodeURIComponent(request.params.entityId);
      const propertyKey = decodeURIComponent(request.params.propertyKey);
      const editor = editorOf(request);
      try {
        return await svc.setManualClaim({
          entityId,
          propertyKey,
          value: request.body?.value,
          evidence: request.body?.evidence ?? null,
          actor: editor.actor,
          source: editor.source,
          runId: editor.runId,
        });
      } catch (e) {
        return replyForManualEditError(reply, e);
      }
    },
  );

  // Remove the caller's own `manual:<actor>` claim (admins may target another
  // actor via ?actor=, or an agent's claim via ?agent=). Falls back to the
  // next-ranked claim. Idempotent: nothing to remove → 204.
  server.delete<{
    Params: { entityId: string; propertyKey: string };
    // A parameter given more than once arrives as an array.
    Querystring: { actor?: string | string[]; agent?: string | string[] };
  }>(
    '/:entityId/:propertyKey/manual',
    { config: MANUAL_WRITE_RATE_LIMIT, onRequest: addressLimit, preHandler: manualWriteGate() },
    async (request, reply) => {
      const svc = requireManualEditService(reply);
      if (!svc) return reply;
      const entityId = decodeURIComponent(request.params.entityId);
      const propertyKey = decodeURIComponent(request.params.propertyKey);

      // `?actor=` lets an admin revert another user's manual claim. A
      // non-admin supplying it is an authorization escalation attempt → 403,
      // never silently honored. Absent/empty param = revert the caller's own.
      const requestedActor = singleQueryValue(request.query.actor);
      const actorNamed = requestedActor !== undefined && requestedActor !== '';
      const requestedAgent = singleQueryValue(request.query.agent);
      let targetActor: string | undefined;
      let targetAgentId: string | undefined;
      const editor = editorOf(request);
      const isAdminPerson = !editor.ownEdgesOnly && request.ctx.user.role === 'admin';
      // `?agent=` lets an admin remove an agent's claim. Same rule as `?actor=`:
      // only a person with the admin role, never an agent principal. A request
      // that names `agent` removes that agent's claim or is refused; even when
      // empty, it never falls back to the caller's own claim.
      if (requestedAgent !== undefined) {
        if (!isAdminPerson) {
          return reply.status(403).send({
            error: { code: 'FORBIDDEN', message: 'Only admins may remove an agent’s claim.' },
          });
        }
        if (requestedAgent === null || !UUID.test(requestedAgent)) {
          return reply.status(400).send({
            error: { code: 'VALIDATION_ERROR', message: 'agent must be one agent id (a UUID).' },
          });
        }
        if (actorNamed) {
          return reply.status(400).send({
            error: {
              code: 'VALIDATION_ERROR',
              message: 'Give either actor or agent, not both.',
            },
          });
        }
        targetAgentId = requestedAgent;
      }
      if (actorNamed) {
        if (!isAdminPerson) {
          return reply.status(403).send({
            error: {
              code: 'FORBIDDEN',
              message: 'Only admins may revert another user’s manual claim.',
            },
          });
        }
        if (requestedActor === null) {
          return reply.status(400).send({
            error: { code: 'VALIDATION_ERROR', message: 'Give actor once.' },
          });
        }
        targetActor = requestedActor;
      }

      try {
        return await svc.revertManualClaim({
          entityId,
          propertyKey,
          actor: editor.actor,
          source: editor.source,
          runId: editor.runId,
          targetActor,
          targetAgentId,
        });
      } catch (e) {
        if (e instanceof ManualEditNotFoundError && e.code === 'NO_MANUAL_CLAIM') {
          // Idempotent: nothing to remove. No body on 204.
          return reply.status(204).send();
        }
        return replyForManualEditError(reply, e);
      }
    },
  );

  server.get<{ Params: { entityId: string } }>(
    '/:entityId',
    { config: READ_RATE_LIMIT },
    async (request, reply) => {
      const entityId = decodeURIComponent(request.params.entityId);
      const result = await service.getClaimsForEntity(entityId);
      if (!result) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: `Entity ${entityId} not found` },
        });
      }
      return result;
    },
  );
};

// Map a RelationEditService error to its HTTP response per the T4b contract:
//   RelationEditValidationError (INVALID_RELATION_TYPE / SELF_LOOP /
//     ENDPOINT_LABEL_MISMATCH)              → 400
//   RelationEditNotFoundError   (ENDPOINT_NOT_FOUND) → 404
//   RelationEditConflictError   (CONNECTOR_EDGE | CARDINALITY_VIOLATION) → 409
// Anything else is unexpected → rethrow to the global error handler (500).
function replyForRelationEditError(reply: FastifyReply, e: unknown): FastifyReply {
  if (e instanceof RelationEditValidationError) {
    return reply.status(400).send({ error: { code: e.code, message: e.message } });
  }
  if (e instanceof RelationEditNotFoundError) {
    return reply.status(404).send({ error: { code: e.code, message: e.message } });
  }
  if (e instanceof RelationEditConflictError) {
    return reply.status(409).send({ error: { code: e.code, message: e.message } });
  }
  throw e;
}

// Manual RELATIONS write path (v1b). Author/remove a `manual:<actor>` edge that
// is distinguishable from connector topology by its positive `_manual_actor`
// provenance marker. Registered near the claim routes (server.ts), behind the
// same gate ladder + principal-keyed rate limit.
export const relationsRoutes: FastifyPluginAsync = async (server) => {
  const addressLimit = perAddressLimit(server);
  const requireRelationEditService = (reply: FastifyReply): RelationEditService | null => {
    if (!server.relationEditService) {
      reply.status(503).send({
        error: {
          code: 'MANUAL_EDIT_DISABLED',
          message: 'Manual editing is not wired on this deployment.',
        },
      });
      return null;
    }
    return server.relationEditService;
  };

  server.post<{
    Body: { from?: string; to?: string; type?: string; properties?: Record<string, unknown> };
  }>(
    '/',
    { config: MANUAL_WRITE_RATE_LIMIT, onRequest: addressLimit, preHandler: manualWriteGate() },
    async (request, reply) => {
      const svc = requireRelationEditService(reply);
      if (!svc) return reply;
      const { from, to, type, properties } = request.body ?? {};
      if (
        typeof from !== 'string' ||
        typeof to !== 'string' ||
        typeof type !== 'string' ||
        !from ||
        !to ||
        !type
      ) {
        return reply.status(400).send({
          error: { code: 'INVALID_BODY', message: 'from, to and type are required strings.' },
        });
      }
      try {
        // actor is ALWAYS the authenticated principal, never client-supplied.
        const editor = editorOf(request);
        const result = await svc.addRelation({
          from,
          to,
          type,
          properties,
          actor: editor.actor,
          source: editor.source,
          runId: editor.runId,
        });
        return reply.status(200).send(result);
      } catch (e) {
        return replyForRelationEditError(reply, e);
      }
    },
  );

  server.delete<{
    Body: { from?: string; to?: string; type?: string };
  }>(
    '/',
    { config: MANUAL_WRITE_RATE_LIMIT, onRequest: addressLimit, preHandler: manualWriteGate() },
    async (request, reply) => {
      const svc = requireRelationEditService(reply);
      if (!svc) return reply;
      const { from, to, type } = request.body ?? {};
      if (
        typeof from !== 'string' ||
        typeof to !== 'string' ||
        typeof type !== 'string' ||
        !from ||
        !to ||
        !type
      ) {
        return reply.status(400).send({
          error: { code: 'INVALID_BODY', message: 'from, to and type are required strings.' },
        });
      }
      try {
        const editor = editorOf(request);
        const deleted = await svc.deleteRelation({
          from,
          to,
          type,
          actor: editor.actor,
          runId: editor.runId,
          ownedBy: editor.ownEdgesOnly ? editor.actor : undefined,
        });
        if (!deleted) {
          // Idempotent: nothing matched. No body on 204.
          return reply.status(204).send();
        }
        return reply.status(200).send({ deleted: true });
      } catch (e) {
        return replyForRelationEditError(reply, e);
      }
    },
  );
};

export const conflictsRoutes: FastifyPluginAsync = async (server) => {
  const service = new ClaimService(server.neo4jService, server.schemaService);

  server.get<{
    Querystring: { label?: string; tier?: string; limit?: string };
  }>('/', { config: READ_RATE_LIMIT }, async (request) => {
    const { label, tier, limit } = request.query;
    const tierNum = tier ? Number(tier) : undefined;
    return service.listConflicts({
      label,
      tier: Number.isFinite(tierNum) ? tierNum : undefined,
      limit: limit ? Math.min(Number(limit), 500) : 100,
    });
  });
};

export default claimsRoutes;
