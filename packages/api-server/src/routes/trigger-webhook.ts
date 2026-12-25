// A trigger's inbound webhook (mounted /api/triggers): POST /:id/webhook.
//
// Public: require-auth's PUBLIC_PATH_PATTERNS let a POST to this path through
// without a session, so the HMAC signature is the entire authentication. The
// handler's numbered steps are the security boundary and their order matters:
// nothing is parsed before the signature is verified, an unknown trigger cannot
// be told from a bad signature, and nothing the caller sent is logged. Read the
// comments before reordering anything.
//
// Its own plugin, so that its parser, which hands the handler the raw bytes,
// does not reach the trigger definition routes under the same prefix.
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { SecretBoxError, type FireResult } from '@shipit-ai/agents';
import { blockingChecks, type AiCheck, type AiStatus } from '../services/ai/ai-status-service.js';
import { NO_KEY } from './triggers.js';

const BODY_LIMIT = 65_536;
/** Requests a minute to one trigger, from anywhere. */
const TRIGGER_RATE_LIMIT_MAX = 120;
const SIGNATURE_PREFIX = 'sha256=';
const SIGNATURE = /^sha256=[0-9a-fA-F]{64}$/;
const DELIVERY_HEADER = 'x-shipit-delivery';
const MAX_DELIVERY_ID = 200;

const NOT_SET_UP: AiCheck = {
  name: 'enabled',
  ok: false,
  detail: 'Agent features are not set up on this server.',
};

function fail(reply: FastifyReply, status: number, code: string, message: string): FastifyReply {
  return reply.status(status).send({ error: { code, message } });
}

// The one answer for every request that is not provably this trigger's: no or
// a malformed signature, an unknown id, another kind, no secret, a secret that
// does not open, a signature that does not match (D9).
const refuse = (reply: FastifyReply) =>
  fail(reply, 401, 'INVALID_SIGNATURE', 'The signature is missing or does not match.');

function unavailable(reply: FastifyReply, message: string, checks: AiCheck[]): FastifyReply {
  return reply.status(503).send({ error: { code: 'AI_UNAVAILABLE', message }, checks });
}

const failingChecks = (status: AiStatus | null): AiCheck[] =>
  status ? blockingChecks(status) : [NOT_SET_UP];

// The same answer for every id, so a database error tells nothing about which
// exist. The log line has the id and the message only: a database error object
// can quote what it was given, and that may be the body.
function databaseDown(
  request: FastifyRequest,
  reply: FastifyReply,
  triggerId: string,
  err: unknown,
): FastifyReply {
  request.log.error(
    { triggerId, error: err instanceof Error ? err.message : String(err) },
    'trigger webhook: the database failed',
  );
  return unavailable(reply, 'The trigger store is not reachable right now.', [
    { name: 'database', ok: false, detail: 'The database is not reachable.' },
  ]);
}

/**
 * Whether any string or key in a parsed JSON value holds U+0000, which
 * Postgres cannot store in text or jsonb. Iterative, so deep nesting cannot
 * overflow the stack; it visits each value once, and a value takes at least
 * one byte of a body of at most BODY_LIMIT bytes, so the walk is bounded.
 */
function holdsNul(value: unknown): boolean {
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const next = pending.pop();
    if (typeof next === 'string') {
      if (next.includes('\u0000')) return true;
    } else if (Array.isArray(next)) {
      for (const item of next) pending.push(item);
    } else if (next !== null && typeof next === 'object') {
      for (const [key, inner] of Object.entries(next)) {
        if (key.includes('\u0000')) return true;
        pending.push(inner);
      }
    }
  }
  return false;
}

/** The X-ShipIt-Delivery value, null when none was sent; not ok when it was sent twice or is not 1 to 200 characters. */
function readDelivery(request: FastifyRequest): { ok: true; id: string | null } | { ok: false } {
  const value = request.headers[DELIVERY_HEADER];
  if (value === undefined) return { ok: true, id: null };
  // Node joins a repeated header into one value; the raw headers still show the repeat.
  const { rawHeaders } = request.raw;
  let sent = 0;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (rawHeaders[i]!.toLowerCase() === DELIVERY_HEADER) sent += 1;
  }
  if (typeof value !== 'string' || sent > 1) return { ok: false };
  if (value.length < 1 || value.length > MAX_DELIVERY_ID) return { ok: false };
  return { ok: true, id: value };
}

function answer(reply: FastifyReply, result: FireResult): FastifyReply {
  switch (result.outcome) {
    case 'started':
      return reply.status(202).send({ outcome: 'started', runId: result.runId });
    case 'duplicate':
    case 'disabled':
      return reply.status(200).send({ outcome: result.outcome });
    case 'rate_limited':
      return fail(reply, 429, 'RATE_LIMITED', result.detail);
    // A webhook firing is never part of a chain, so loop_blocked cannot happen;
    // it would be a firing that did not start, like skipped.
    case 'skipped':
    case 'loop_blocked':
      return fail(reply, 409, 'TRIGGER_SKIPPED', result.detail);
    case 'queue_unavailable':
      return fail(reply, 503, 'QUEUE_UNAVAILABLE', 'The run queue is not reachable right now.');
    case 'not_found':
      // Deleted while this request was on its way: answered as if it never existed.
      return refuse(reply);
    default: {
      const unhandled: never = result;
      throw new Error(`Unhandled firing outcome: ${JSON.stringify(unhandled)}`);
    }
  }
}

const triggerWebhookRoutes: FastifyPluginAsync = async (server) => {
  // Every body reaches the handler as the bytes that were sent: the signature
  // is over those bytes, and nothing may be parsed before it is verified. The
  // parsers this plugin inherited (Fastify's JSON one and the root's text and
  // YAML ones) are dropped, and one that keeps the Buffer takes every type.
  // Naming application/json replaces Fastify's own JSON parser in this plugin.
  server.removeAllContentTypeParsers();
  const keepBytes = (
    _request: FastifyRequest,
    body: Buffer,
    done: (err: null, body: Buffer) => void,
  ) => done(null, body);
  server.addContentTypeParser('application/json', { parseAs: 'buffer' }, keepBytes);
  server.addContentTypeParser('*', { parseAs: 'buffer' }, keepBytes);

  // Two limits apply: the per-address one every route has (the global hook,
  // left in place) and this per-trigger one, so a flood at one trigger does
  // not slow another. The id in any letter case is the same trigger.
  //
  // Not config.rateLimit, and not server.rateLimit(): the first replaces the
  // per-address limit on this route, and of two limiter hooks from the same
  // plugin registration the second is skipped (the plugin marks a request as
  // limited). createRateLimit counts without that mark, so both limits count.
  const perTrigger = server.createRateLimit({
    max: TRIGGER_RATE_LIMIT_MAX,
    timeWindow: '1 minute',
    keyGenerator: (request) => `trigger:${(request.params as { id: string }).id.toLowerCase()}`,
  });
  // Runs before the body is read. Refused the way the plugin refuses: a 429
  // error through the house error handler, with the plugin's headers.
  const limitPerTrigger = async (request: FastifyRequest, reply: FastifyReply) => {
    const limit = await perTrigger(request);
    if (limit.isAllowed || !limit.isExceeded) return;
    reply.headers({
      'ratelimit-limit': limit.max,
      'ratelimit-remaining': 0,
      'ratelimit-reset': limit.ttlInSeconds,
      'retry-after': limit.ttlInSeconds,
    });
    throw Object.assign(new Error(`Rate limit exceeded, retry in ${limit.ttlInSeconds} seconds`), {
      statusCode: 429,
      code: 'TOO_MANY_REQUESTS',
    });
  };

  server.post<{ Params: { id: string } }>(
    '/:id/webhook',
    {
      // A larger body is refused from its Content-Length before it is read,
      // or, sent without one, as soon as it passes the limit.
      bodyLimit: BODY_LIMIT,
      onRequest: limitPerTrigger,
    },
    async (request, reply) => {
      // ── 1. The signature header's shape, before anything else is looked at.
      const signature = request.headers['x-shipit-signature'];
      if (typeof signature !== 'string' || !SIGNATURE.test(signature)) return refuse(reply);

      // ── 2. No platform key, no secret can be opened. The same for every id,
      //       so this tells a caller nothing about any trigger.
      const box = server.secretBox;
      const store = server.triggerStore;
      if (!box || !store) {
        const status = server.aiStatus ? await server.aiStatus.status() : null;
        if (!box) {
          return unavailable(reply, 'Webhook triggers are not available on this server.', [
            status?.checks.find((c) => c.name === 'key') ?? NO_KEY,
          ]);
        }
        return unavailable(
          reply,
          'Agent features are not available on this server.',
          failingChecks(status),
        );
      }

      // ── 3. The trigger and its sealed secret. Every way this fails gets the
      //       answer a bad signature gets, so which ids exist stays unknown;
      //       a database error is one answer for every id.
      const { id } = request.params;
      let trigger: Awaited<ReturnType<typeof store.get>>;
      let sealed: Awaited<ReturnType<typeof store.sealedSecret>>;
      try {
        [trigger, sealed] = await Promise.all([store.get(id), store.sealedSecret(id)]);
      } catch (err) {
        return databaseDown(request, reply, id, err);
      }
      if (!trigger || trigger.kind !== 'webhook' || !sealed) return refuse(reply);
      let secret: string;
      try {
        secret = box.open(sealed);
      } catch (err) {
        if (err instanceof SecretBoxError) return refuse(reply);
        throw err;
      }

      // ── 4. The signature over the exact bytes received, compared in constant
      //       time. Step 1 made both sides 32 bytes.
      const raw = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
      const expected = createHmac('sha256', secret).update(raw).digest();
      const given = Buffer.from(signature.slice(SIGNATURE_PREFIX.length), 'hex');
      if (!timingSafeEqual(expected, given)) return refuse(reply);

      // Verified: from here on the request comes from whoever holds the secret.

      // ── 5. Only now are the bytes parsed. Any JSON value is a body, except
      //       one the run's input cannot store.
      let body: unknown;
      try {
        body = JSON.parse(raw.toString('utf8'));
      } catch {
        return fail(reply, 400, 'INVALID_BODY', 'The body must be JSON.');
      }
      if (holdsNul(body)) {
        return fail(
          reply,
          400,
          'INVALID_BODY',
          'The body contains a character the server cannot store (U+0000).',
        );
      }

      // ── 6. The delivery id is the dedupe key. Without one every delivery is
      //       new, so nothing is deduplicated.
      const delivery = readDelivery(request);
      if (!delivery.ok) {
        return fail(
          reply,
          400,
          'INVALID_DELIVERY',
          `X-ShipIt-Delivery must be sent once, and be 1 to ${MAX_DELIVERY_ID} characters.`,
        );
      }

      // ── 7. Starting a run needs the whole platform.
      const firer = server.triggerFirer;
      const status = server.aiStatus ? await server.aiStatus.status() : null;
      if (!firer || !status?.available) {
        return unavailable(
          reply,
          'Agent features are not available on this server.',
          failingChecks(status),
        );
      }

      // ── 8. Fire. No transaction is held here: the firer locks the trigger's
      //       row on a connection of its own.
      let result: FireResult;
      try {
        result = await firer.fire({
          triggerId: trigger.id,
          dedupeKey: delivery.id ?? randomUUID(),
          state: { body, deliveryId: delivery.id },
        });
      } catch (err) {
        return databaseDown(request, reply, trigger.id, err);
      }
      // The trigger, the outcome and the run: never the secret, the signature,
      // the delivery id or the body.
      request.log.info(
        {
          triggerId: trigger.id,
          outcome: result.outcome,
          ...(result.outcome === 'started' && { runId: result.runId }),
        },
        'trigger webhook: fired',
      );
      return answer(reply, result);
    },
  );
};

export default triggerWebhookRoutes;
