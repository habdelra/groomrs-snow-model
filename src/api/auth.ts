import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';

// Shared-key authentication. When the service is configured with one or more
// API keys (SNOW_MODEL_API_KEYS, comma-separated so a key can be rotated
// without downtime), every route except the liveness probe needs
// `Authorization: Bearer <key>`. With no keys configured the service is open,
// which is only safe while it listens on 127.0.0.1.

// Paths a caller may reach without a key. The liveness probe answers only
// `{ ok: true }` and is what the Compose healthcheck calls.
const OPEN_PATHS = new Set(['/health/live']);

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

export function parseApiKeys(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((k) => k.trim())
    .filter((k) => k.length > 0);
}

// Compares fixed-length digests so neither the comparison time nor an early
// exit reveals how much of a key matched, or its length.
export function keyMatches(presented: string, keys: Buffer[]): boolean {
  const d = digest(presented);
  let match = false;
  for (const k of keys) if (timingSafeEqual(d, k)) match = true;
  return match;
}

function bearerToken(req: FastifyRequest): string | null {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return null;
  const m = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header);
  return m ? m[1]! : null;
}

export function registerAuth(app: FastifyInstance, apiKeys: string[]): void {
  if (apiKeys.length === 0) {
    app.log.warn(
      'SNOW_MODEL_API_KEYS is not set: the API is unauthenticated. Only listen on 127.0.0.1 like this.',
    );
    return;
  }
  const digests = apiKeys.map(digest);
  app.addHook('onRequest', async (req, reply) => {
    const path = req.url.split('?', 1)[0]!;
    if (OPEN_PATHS.has(path)) return;
    const token = bearerToken(req);
    if (token !== null && keyMatches(token, digests)) return;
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
