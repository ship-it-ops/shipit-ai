import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';

export function errorHandler(
  error: FastifyError,
  _request: FastifyRequest,
  reply: FastifyReply,
): void {
  const statusCode = error.statusCode ?? 500;
  // @fastify/rate-limit refuses with a 429 that carries no code.
  const code = error.code ?? (statusCode === 429 ? 'TOO_MANY_REQUESTS' : 'INTERNAL_ERROR');
  const message = statusCode >= 500 ? 'Internal server error' : error.message;

  reply.status(statusCode).send({
    error: { code, message },
  });
}
