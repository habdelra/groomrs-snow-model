import type { FastifyInstance, FastifyRequest } from 'fastify';
import { findCaller, touchApiKey, type Caller } from './keys.ts';

// Every route except the liveness probe needs `Authorization: Bearer <key>`
// with a live key from `api_keys` (src/api/keys.ts). The caller's key name is
// added to the request's log lines, so traffic is attributable.

// Paths a caller may reach without a key. The liveness probe answers only
// `{ ok: true }` and is what the Compose healthcheck calls.
const OPEN_PATHS = new Set(['/health/live']);

export type FindCaller = (key: string) => Promise<Caller | null>;

declare module 'fastify' {
  interface FastifyRequest {
    caller?: Caller;
  }
}

function bearerToken(req: FastifyRequest): string | null {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return null;
  const m = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header);
  return m ? m[1]! : null;
}

export function registerAuth(
  app: FastifyInstance,
  deps: { findCaller?: FindCaller; touch?: (id: string) => Promise<void> } = {},
): void {
  const find = deps.findCaller ?? findCaller;
  const touch = deps.touch ?? touchApiKey;
  app.addHook('onRequest', async (req, reply) => {
    const path = req.url.split('?', 1)[0]!;
    if (OPEN_PATHS.has(path)) return;
    const token = bearerToken(req);
    const caller = token === null ? null : await find(token);
    if (caller) {
      req.caller = caller;
      req.log = req.log.child({ apiKey: caller.name });
      reply.log = req.log;
      touch(caller.id).catch((err: unknown) =>
        req.log.warn({ err }, 'could not record the key was used'),
      );
      return;
    }
    return reply
      .code(401)
      .header('www-authenticate', 'Bearer')
      .send({
        error: 'unauthorized',
        message:
          token === null
            ? 'send the API key as "Authorization: Bearer <key>"'
            : 'the API key is not valid',
      });
  });
}
