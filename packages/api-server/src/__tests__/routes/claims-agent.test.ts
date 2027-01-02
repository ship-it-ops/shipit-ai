// An agent acting through the claim and relation routes: who the edit is
// attributed to, which edges it may remove, and what it may not do.
// The route is registered on a bare Fastify instance whose request context is
// set by a hook, so the principal can be an agent without the auth stack.
import { describe, it, expect, afterEach } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import type { AuthPrincipal } from '@shipit-ai/shared';
import { buildCapabilitySet } from '@shipit-ai/shared';
import claimsRoutes, {
  relationsRoutes,
  editorOf,
  manualWriteRateMax,
} from '../../routes/claims.js';
import { ManualEditNotFoundError } from '../../services/manual-edit-service.js';

function principal(over: Partial<AuthPrincipal>): AuthPrincipal {
  return {
    id: 'u1',
    email: 'alice@example.com',
    displayName: 'Alice',
    provider: 'oidc',
    role: 'member',
    capabilities: ['graph:write'],
    ...over,
  };
}

const AGENT = principal({
  id: 'agent:a1',
  email: '',
  displayName: 'agent:a1',
  provider: 'agent',
  runId: 'run-7',
});

function req(user: AuthPrincipal): FastifyRequest {
  return { ctx: { user } } as unknown as FastifyRequest;
}

describe('editorOf', () => {
  it('attributes a person’s edit to their manual source, with every edge in reach', () => {
    expect(editorOf(req(principal({})))).toEqual({
      actor: 'alice@example.com',
      source: 'manual:alice@example.com',
      runId: null,
      ownEdgesOnly: false,
    });
  });

  it('attributes an agent’s edit to its own source and its run, own edges only', () => {
    expect(editorOf(req(AGENT))).toEqual({
      actor: 'agent:a1',
      source: 'agent:a1',
      runId: 'run-7',
      ownEdgesOnly: true,
    });
  });
});

describe('manual-write budget', () => {
  it('gives an agent the same small budget as a token, and a person the larger one', () => {
    expect(manualWriteRateMax(req(AGENT))).toBe(20);
    expect(manualWriteRateMax(req(principal({ provider: 'mcp-token' })))).toBe(20);
    expect(manualWriteRateMax(req(principal({})))).toBe(60);
  });
});

describe('routes with an agent principal', () => {
  let server: FastifyInstance;
  afterEach(async () => {
    await server.close();
  });

  async function build(user: AuthPrincipal, services: Record<string, unknown> = {}) {
    server = Fastify();
    // The manual-write routes count requests through the server's rate limiter.
    await server.register(rateLimit, { max: 200, timeWindow: '1 minute' });
    server.decorate('neo4jService', {} as never);
    server.decorate('schemaService', {} as never);
    for (const [k, v] of Object.entries(services)) server.decorate(k, v as never);
    server.decorateRequest('ctx', null as never);
    server.addHook('onRequest', async (request) => {
      request.ctx = {
        user,
        org: 'default',
        capabilities: buildCapabilitySet(user.capabilities),
        requestId: 'r1',
      };
    });
    await server.register(claimsRoutes, { prefix: '/api/claims' });
    await server.register(relationsRoutes, { prefix: '/api/relations' });
    await server.ready();
  }

  it('keeps verification to people', async () => {
    await build(AGENT);
    const res = await server.inject({
      method: 'POST',
      url: '/api/claims/repo%3A1/team/verify',
      payload: { value: 'Platform' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
  });

  it('keeps review decisions to people', async () => {
    await build(AGENT);
    const res = await server.inject({
      method: 'POST',
      url: '/api/claims/review/resolve',
      payload: { entityId: 'repo:1', propertyKey: 'team', action: 'accept' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
  });

  it('passes the agent’s source, actor and run to a claim write', async () => {
    let seen: unknown;
    await build(AGENT, {
      manualEditService: {
        setManualClaim: async (input: unknown) => {
          seen = input;
          return { property: {}, claimsRev: 1 };
        },
      },
    });
    const res = await server.inject({
      method: 'POST',
      url: '/api/claims/repo%3A1/team/manual',
      payload: { value: 'Platform' },
    });
    expect(res.statusCode).toBe(200);
    expect(seen).toMatchObject({ actor: 'agent:a1', source: 'agent:a1', runId: 'run-7' });
  });

  it('limits an agent’s relation delete to its own edges', async () => {
    let seen: unknown;
    await build(AGENT, {
      relationEditService: {
        deleteRelation: async (input: unknown) => {
          seen = input;
          return false;
        },
      },
    });
    const res = await server.inject({
      method: 'DELETE',
      url: '/api/relations',
      payload: { from: 'a', to: 'b', type: 'OWNS' },
    });
    expect(res.statusCode).toBe(204);
    expect(seen).toMatchObject({ actor: 'agent:a1', ownedBy: 'agent:a1', runId: 'run-7' });
  });

  it('lets a person’s relation delete reach any manual edge', async () => {
    let seen: Record<string, unknown> = {};
    await build(principal({}), {
      relationEditService: {
        deleteRelation: async (input: Record<string, unknown>) => {
          seen = input;
          return true;
        },
      },
    });
    await server.inject({
      method: 'DELETE',
      url: '/api/relations',
      payload: { from: 'a', to: 'b', type: 'OWNS' },
    });
    expect(seen.actor).toBe('alice@example.com');
    expect(seen.ownedBy).toBeUndefined();
  });

  describe('removing an agent’s claim', () => {
    const AGENT_ID = '3f2b8c1e-5a4d-4e6f-9a1b-2c3d4e5f6a7b';
    const ADMIN = principal({ role: 'admin', email: 'admin@example.com' });
    const url = (qs: string) => `/api/claims/repo%3A1/team/manual?${qs}`;

    function removalService(seen: unknown[], throwNone = false) {
      return {
        manualEditService: {
          revertManualClaim: async (input: unknown) => {
            seen.push(input);
            if (throwNone) throw new ManualEditNotFoundError('none', 'NO_MANUAL_CLAIM');
            return { property: {}, claimsRev: 2 };
          },
        },
      };
    }

    it('lets an admin remove an agent’s claim', async () => {
      const seen: unknown[] = [];
      await build(ADMIN, removalService(seen));
      const res = await server.inject({ method: 'DELETE', url: url(`agent=${AGENT_ID}`) });
      expect(res.statusCode).toBe(200);
      expect(seen[0]).toMatchObject({ actor: 'admin@example.com', targetAgentId: AGENT_ID });
    });

    it('refuses a non-admin who asks to remove an agent’s claim', async () => {
      const seen: unknown[] = [];
      await build(principal({}), removalService(seen));
      const res = await server.inject({ method: 'DELETE', url: url(`agent=${AGENT_ID}`) });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('FORBIDDEN');
      expect(seen).toHaveLength(0);
    });

    it('refuses an agent principal that asks to remove an agent’s claim', async () => {
      const seen: unknown[] = [];
      await build({ ...AGENT, role: 'admin' }, removalService(seen));
      const res = await server.inject({ method: 'DELETE', url: url(`agent=${AGENT_ID}`) });
      expect(res.statusCode).toBe(403);
      expect(seen).toHaveLength(0);
    });

    it('refuses an agent id that is not a UUID', async () => {
      const seen: unknown[] = [];
      await build(ADMIN, removalService(seen));
      const res = await server.inject({ method: 'DELETE', url: url('agent=not-a-uuid') });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
      expect(seen).toHaveLength(0);
    });

    it('refuses a non-admin who sends an agent id that is not a UUID', async () => {
      const seen: unknown[] = [];
      await build(principal({}), removalService(seen));
      const res = await server.inject({ method: 'DELETE', url: url('agent=not-a-uuid') });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('FORBIDDEN');
      expect(seen).toHaveLength(0);
    });

    it('refuses an empty agent id rather than reverting the admin’s own claim', async () => {
      const seen: unknown[] = [];
      await build(ADMIN, removalService(seen));
      const res = await server.inject({ method: 'DELETE', url: url('agent=') });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
      expect(seen).toHaveLength(0);
    });

    it('refuses an agent id given more than once', async () => {
      const seen: unknown[] = [];
      await build(ADMIN, removalService(seen));
      const res = await server.inject({
        method: 'DELETE',
        url: url(`agent=${AGENT_ID}&agent=${AGENT_ID}`),
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
      expect(seen).toHaveLength(0);
    });

    it('refuses actor and agent together', async () => {
      const seen: unknown[] = [];
      await build(ADMIN, removalService(seen));
      const res = await server.inject({
        method: 'DELETE',
        url: url(`agent=${AGENT_ID}&actor=bob%40example.com`),
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
      expect(seen).toHaveLength(0);
    });

    it('answers 204 when the agent has no claim there', async () => {
      await build(ADMIN, removalService([], true));
      const res = await server.inject({ method: 'DELETE', url: url(`agent=${AGENT_ID}`) });
      expect(res.statusCode).toBe(204);
    });
  });
});
