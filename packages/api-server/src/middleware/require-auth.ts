import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  buildCapabilitySet,
  hasCapability,
  type AuthPrincipal,
  type Config,
  type RequestContext,
  SYSTEM_CONTEXT,
} from '@shipit-ai/shared';
import { RUN_TOKEN_PREFIX, type RunTokens } from '@shipit-ai/agents';

// The auth boundary. Every request lands here before any route handler
// runs. Resolution order:
//
//   0. Setup mode → only the setup allow-list answers (see below).
//   1. Authorization: Bearer shipit_run_<runId>.<mac> → the agent of that run,
//      while the run is running. Checked before the sign-in-off shortcut so an
//      agent's request is the agent's in local development too.
//   2. accessControl.auth.enabled === false → synthesize a principal from
//      frontend.devUser. Existing local-dev flow keeps working without
//      any IdP configured.
//   3. Path matches the public allow-list (/api/health, /api/auth/*,
//      /api/mcp/info; PUBLIC_PATH_PREFIXES), or method and path match a
//      public pattern (POST /api/triggers/<uuid>/webhook;
//      PUBLIC_PATH_PATTERNS) → attach an anonymous principal so the route
//      can run without 401-ing pre-login probes.
//   4. Authorization: Bearer <token> → personal (MCP) token, validated by
//      TokenService.
//   5. request.session.principal is set (populated by /api/auth/callback
//      in Stage B4) → rebuild the RequestContext from the stored principal.
//   6. None of the above → 401.

declare module 'fastify' {
  interface FastifyRequest {
    ctx: RequestContext;
  }
  interface FastifyInstance {
    /** Checks run tokens; absent when SHIPIT_AGENT_PLATFORM_KEY is not usable. */
    runTokens?: RunTokens;
  }
  // Augmentation so request.session.principal is well-typed once Stage B4
  // sets it from the OIDC / GitHub callback. The optional field doesn't
  // exist until login completes; require-auth treats its absence as
  // "no session" and emits 401.
  interface Session {
    principal?: AuthPrincipal;
    org?: string;
  }
}

// Public paths that bypass auth even when it's enabled. /api/health
// powers external uptime checks; the specific /api/auth/* endpoints
// listed below need pre-login access so the login flow itself can run
// (providers list, login start, IdP callback, logout); /api/mcp/info is
// read by the /ai/mcp page so admins can verify their MCP setup
// before they have any token.
//
// Note: /api/auth/me is intentionally NOT public. When auth is enabled
// and the user has no session, /me should 401 (so the web-UI redirects
// to /login) — that 401 is best emitted here, not in the route handler,
// so a single code path owns the auth-required response.
const PUBLIC_PATH_PREFIXES: ReadonlyArray<string> = [
  '/api/health',
  '/api/auth/providers',
  '/api/auth/login/',
  '/api/auth/callback/',
  '/api/auth/logout',
  '/api/mcp/info',
  // GitHub webhook receiver: HMAC is the entire auth boundary (see
  // routes/webhooks.ts). Exact match, no trailing slash — only POST /github.
  '/api/webhooks/github',
];

// Public routes that cannot be written as a prefix, each for one method only,
// so a later route on the same path is not public by accident. Not public in
// setup mode.
// A trigger's inbound webhook: its HMAC signature is the entire auth boundary
// (see routes/trigger-webhook.ts). Only a UUID and nothing after /webhook.
const PUBLIC_PATH_PATTERNS: ReadonlyArray<{ method: string; pattern: RegExp }> = [
  {
    method: 'POST',
    pattern:
      /^\/api\/triggers\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/webhook$/i,
  },
];

const ANONYMOUS_PRINCIPAL: AuthPrincipal = {
  id: 'anonymous',
  email: '',
  displayName: 'Anonymous',
  provider: 'dev-fallback',
  role: 'member',
  capabilities: [],
};

// First-run setup mode: ONLY these paths respond; everything else 401s
// with SETUP_MODE — including the normal public allow-list (/api/auth/*,
// /api/mcp/info), since none of it is usable before auth is configured.
// /api/health stays up for the k8s readiness probe and the web-UI's mode
// probe; the manifest paths are the GitHub App flow the wizard drives
// (app-manifest-callback is where GitHub browser-redirects back to —
// blocking it would dead-end the flow after App creation).
const SETUP_PUBLIC_PATHS: ReadonlyArray<string> = [
  '/api/health',
  '/api/setup/',
  '/api/connectors/github/manifest',
  '/api/connectors/github/manifest/',
  '/api/connectors/github/app-manifest-callback',
  // GitHub webhook receiver: reachable during first-boot setup so the
  // receiver 202s instead of 401-storming GitHub into auto-disabling the
  // webhook before setup completes (see routes/webhooks.ts). HMAC still gates.
  '/api/webhooks/github',
];

// The allow-listed setup routes get an admin-role principal: the manifest
// flow and any future role checks on it should see the same authority the
// wizard would have post-login. Bounded by the path allow-list above and
// by setup mode itself only triggering on genuinely-fresh deployments.
const SETUP_PRINCIPAL: AuthPrincipal = {
  id: 'setup',
  email: '',
  displayName: 'First-run setup',
  provider: 'setup',
  role: 'admin',
  capabilities: ['*'],
};

function buildDevFallbackPrincipal(config: Config | undefined): AuthPrincipal {
  const devUser = config?.frontend.devUser;
  const firstName = devUser?.firstName ?? 'Dev';
  const lastName = devUser?.lastName ?? 'User';
  return {
    id: 'dev-user',
    email: devUser?.email ?? 'dev@shipit.local',
    displayName: `${firstName} ${lastName}`.trim(),
    provider: 'dev-fallback',
    role: 'admin',
    capabilities: devUser?.capabilities ?? ['*'],
  };
}

// An agent acting in a run: it may read the graph and edit it, nothing else.
function agentPrincipal(agentId: string, runId: string): AuthPrincipal {
  return {
    id: `agent:${agentId}`,
    email: '',
    displayName: `agent:${agentId}`,
    provider: 'agent',
    role: 'member',
    capabilities: ['graph:read', 'graph:write'],
    runId,
  };
}

function contextFromPrincipal(
  principal: AuthPrincipal,
  org: string,
  requestId: string,
): RequestContext {
  return {
    user: principal,
    org,
    capabilities: buildCapabilitySet(principal.capabilities),
    requestId,
  };
}

// Fastify's request.url includes the query string; strip it before
// matching so /api/mcp/info?foo=bar still hits the allow-list.
const pathOf = (url: string): string => url.split('?')[0] ?? url;

function matchesAllowList(url: string, allowList: ReadonlyArray<string>): boolean {
  const path = pathOf(url);
  return allowList.some((prefix) =>
    prefix.endsWith('/') ? path.startsWith(prefix) : path === prefix,
  );
}

/** The bearer token of the request, or undefined when it carries none. */
function bearerOf(request: FastifyRequest): string | undefined {
  const authHeader = request.headers.authorization;
  return authHeader?.startsWith('Bearer ') ? authHeader.slice('Bearer '.length).trim() : undefined;
}

/**
 * A run token stands for the run's agent while the run is running. A token
 * that does not verify, a run that is gone and a run that is not running get
 * the same answer. Neither the token nor any part of it is logged.
 */
async function resolveRunToken(
  request: FastifyRequest,
  reply: FastifyReply,
  token: string,
  requestId: string,
): Promise<RequestContext | null> {
  const runId = request.server.runTokens?.verify(token) ?? null;
  const runStore = request.server.runStore;
  const run = runId && runStore ? await runStore.get(runId) : null;
  if (run?.status === 'running') {
    return contextFromPrincipal(agentPrincipal(run.agentId, run.id), 'default', requestId);
  }
  request.log.warn({ path: pathOf(request.url), code: 'TOKEN_INVALID' }, 'auth: rejected request');
  reply.status(401).send({
    error: {
      code: 'TOKEN_INVALID',
      message: 'Run token is invalid, or its run is not running.',
    },
  });
  return null;
}

function isPublicPath(method: string, url: string): boolean {
  return (
    matchesAllowList(url, PUBLIC_PATH_PREFIXES) ||
    PUBLIC_PATH_PATTERNS.some((entry) => entry.method === method && entry.pattern.test(pathOf(url)))
  );
}

async function resolveContext(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<RequestContext | null> {
  const config: Config | undefined = request.server.config;
  const authEnabled = config?.accessControl.auth.enabled ?? false;
  const requestId = request.id ?? randomUUID();

  // Setup mode is checked FIRST — before the auth-disabled fallback and
  // the normal public allow-list — so the only reachable surface on a
  // fresh deployment is the wizard itself.
  if (request.server.setupMode) {
    if (matchesAllowList(request.url, SETUP_PUBLIC_PATHS)) {
      return contextFromPrincipal(SETUP_PRINCIPAL, 'default', requestId);
    }
    request.log.warn(
      { path: request.url.split('?')[0], code: 'SETUP_MODE' },
      'auth: rejected request',
    );
    reply.status(401).send({
      error: {
        code: 'SETUP_MODE',
        message: 'This deployment is in first-run setup mode. Complete setup at /setup.',
      },
    });
    return null;
  }

  // A run token is the runner acting as an agent: it is resolved here, before
  // the sign-in-off shortcut, so the agent is the editor in every deployment.
  // Any other bearer keeps the personal-token path below.
  const bearer = bearerOf(request);
  if (bearer?.startsWith(RUN_TOKEN_PREFIX)) {
    return resolveRunToken(request, reply, bearer, requestId);
  }

  if (!authEnabled) {
    return contextFromPrincipal(buildDevFallbackPrincipal(config), 'default', requestId);
  }

  if (isPublicPath(request.method, request.url)) {
    return contextFromPrincipal(ANONYMOUS_PRINCIPAL, 'default', requestId);
  }

  // Bearer token path. Tokens are minted at /api/tokens and validated by
  // TokenService against the _AccessToken nodes in Neo4j. A valid token
  // produces a principal with provider: 'mcp-token' and capabilities
  // taken from the token's stored scope list.
  if (bearer !== undefined) {
    const tokenService = request.server.tokenService;
    if (!tokenService) {
      reply.status(503).send({
        error: {
          code: 'TOKEN_AUTH_DISABLED',
          message: 'Bearer tokens are not enabled on this deployment.',
        },
      });
      return null;
    }
    const validated = await tokenService.validate(bearer);
    if (!validated) {
      // Log every auth rejection at warn level — production dashboards
      // can't distinguish a mis-typed token from a brute-force sweep
      // without structured signal here. Path is stripped of the query
      // string so secrets accidentally appended (e.g. ?api_key=...) don't
      // ride along into logs.
      request.log.warn(
        { path: request.url.split('?')[0], code: 'TOKEN_INVALID' },
        'auth: rejected request',
      );
      reply.status(401).send({
        error: {
          code: 'TOKEN_INVALID',
          message: 'Bearer token is invalid, revoked, or expired.',
        },
      });
      return null;
    }
    return contextFromPrincipal(
      {
        id: `token:${validated.id}`,
        email: validated.ownerEmail,
        displayName: validated.ownerEmail,
        provider: 'mcp-token',
        role: 'member',
        capabilities: validated.scopes,
      },
      'default',
      requestId,
    );
  }

  // Session cookie path. `request.session` is provided by @fastify/session
  // when the plugin is registered (server.ts only registers it with auth
  // enabled). `principal` is set by the Stage B4 callback handler.
  const principal = request.session?.principal;
  if (principal) {
    const org = request.session.org ?? 'default';
    return contextFromPrincipal(principal, org, requestId);
  }

  // Same auth-rejection log shape as the TOKEN_INVALID path above (see
  // comment there) so dashboards can bucket rejection reasons uniformly.
  request.log.warn(
    { path: request.url.split('?')[0], code: 'AUTH_REQUIRED' },
    'auth: rejected request',
  );
  reply.status(401).send({
    error: {
      code: 'AUTH_REQUIRED',
      message: 'Sign in to continue.',
    },
  });
  return null;
}

/**
 * Reusable authorization preHandler: 403s unless `request.ctx` holds `cap`
 * (the `*` wildcard grants everything — see hasCapability). Run AFTER the
 * registerRequireAuth preHandler has populated `request.ctx`.
 *
 * The anonymous principal carries an empty capability set and is therefore
 * rejected here; MCP-token principals only pass if `cap` is among their
 * granted token scopes. This is the single gate the manual-write routes use
 * for `graph:write`, and the seam future write routes (relations in v1b, a
 * later verify-route retrofit) reuse without re-implementing the check.
 */
export function requireCapability(cap: string) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> => {
    if (hasCapability(request.ctx, cap)) {
      return undefined;
    }
    request.log.warn(
      { path: request.url.split('?')[0], code: 'FORBIDDEN', cap },
      'authz: rejected request',
    );
    return reply.status(403).send({
      error: {
        code: 'FORBIDDEN',
        message: `This action requires the ${cap} capability.`,
      },
    });
  };
}

/**
 * preHandler for actions only an administrator may take (connector and
 * knowledge-container mutations). The check is on the role, not on a
 * capability: a bearer token is always a member, whatever its scopes. Run
 * after registerRequireAuth has populated `request.ctx`.
 */
export async function requireAdmin(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<FastifyReply | void> {
  if (request.ctx.user.role === 'admin') return undefined;
  request.log.warn({ path: request.url.split('?')[0], code: 'FORBIDDEN' }, 'authz: admin required');
  return reply.status(403).send({
    error: { code: 'FORBIDDEN', message: 'This action requires an administrator.' },
  });
}

/**
 * Register the per-request auth + context plumbing on the root server.
 * Called directly (not via `server.register`) so the preHandler is
 * installed in the root scope and reaches every route rather than being
 * confined to a plugin's encapsulation context.
 *
 * The decoration uses a WeakMap-backed getter/setter so Fastify v5's
 * reference-type rule is satisfied (each request reads its own value, not
 * a shared mutable singleton) while still allowing the hook to overwrite
 * the value with `request.ctx = ...`.
 */
export function registerRequireAuth(server: FastifyInstance): void {
  const storage = new WeakMap<FastifyRequest, RequestContext>();

  server.decorateRequest('ctx', {
    getter(this: FastifyRequest) {
      return storage.get(this) ?? SYSTEM_CONTEXT;
    },
    setter(this: FastifyRequest, value: RequestContext) {
      storage.set(this, value);
    },
  });

  server.addHook('preHandler', async (request, reply) => {
    const ctx = await resolveContext(request, reply);
    if (ctx === null) {
      // resolveContext already sent the response; return without setting
      // request.ctx so downstream handlers don't run.
      return reply;
    }
    request.ctx = ctx;
    return undefined;
  });
}
