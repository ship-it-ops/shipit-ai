import { describe, it, expect } from 'vitest';
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { errorHandler } from '../../middleware/error-handler.js';

function answer(error: Partial<FastifyError>): { status: number; body: unknown } {
  const sent: { status: number; body: unknown } = { status: 0, body: undefined };
  const reply = {
    status(code: number) {
      sent.status = code;
      return this;
    },
    send(body: unknown) {
      sent.body = body;
      return this;
    },
  } as unknown as FastifyReply;
  errorHandler(error as FastifyError, {} as FastifyRequest, reply);
  return sent;
}

describe('errorHandler', () => {
  // @fastify/rate-limit throws a 429 without a code; a client reading the code
  // must not be told the server broke.
  it('gives a rate-limit refusal without a code its own code', () => {
    expect(answer({ statusCode: 429, message: 'Rate limit exceeded, retry in 1 minute' })).toEqual({
      status: 429,
      body: {
        error: { code: 'TOO_MANY_REQUESTS', message: 'Rate limit exceeded, retry in 1 minute' },
      },
    });
  });

  it('keeps the code a 429 already carries', () => {
    expect(answer({ statusCode: 429, code: 'QUERY_BUSY', message: 'Busy' }).body).toEqual({
      error: { code: 'QUERY_BUSY', message: 'Busy' },
    });
  });

  it('hides the message of a server error and calls it INTERNAL_ERROR', () => {
    expect(answer({ message: 'connection refused at 10.0.0.5' })).toEqual({
      status: 500,
      body: { error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } },
    });
  });
});
