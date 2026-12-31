import { timingSafeEqual } from 'node:crypto';
import Fastify from 'fastify';

const HEALTH_PATH = '/healthz';
const BEARER_PREFIX = /^Bearer /i;
const INVALID_TOKEN_CHARACTER = /[^A-Za-z0-9_-]/;
const ORIGINS = new Set(['tauri://localhost', 'http://tauri.localhost']);
const PREFLIGHT_VARY = 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers';

export function createHealthApp({ origin, token, sqliteVersion }) {
  if (!ORIGINS.has(origin)) {
    throw new Error('COMPANION_DESKTOP_ORIGIN must be a native Tauri webview origin.');
  }
  if (typeof token !== 'string' || token.length < 32 || INVALID_TOKEN_CHARACTER.test(token)) {
    throw new Error('COMPANION_DESKTOP_TOKEN must be at least 32 URL-safe characters.');
  }

  const app = Fastify({ exposeHeadRoutes: false, forceCloseConnections: true });
  const expectedToken = Buffer.from(token);

  function allowOrigin(request, reply) {
    if (request.headers.origin !== origin) {
      reply.code(403).send({ error: 'Forbidden' });
      return false;
    }
    reply.header('Access-Control-Allow-Origin', origin);
    return true;
  }

  app.get(HEALTH_PATH, (request, reply) => {
    reply.header('Vary', 'Origin').header('Cache-Control', 'no-store');
    if (!allowOrigin(request, reply)) return;

    const authorization = request.headers.authorization;
    if (typeof authorization === 'string' && BEARER_PREFIX.test(authorization)) {
      const credential = authorization.slice(7);
      if (
        Buffer.byteLength(credential) === expectedToken.length &&
        timingSafeEqual(Buffer.from(credential), expectedToken)
      ) {
        return { ok: true, sqliteVersion };
      }
    }
    return reply.header('WWW-Authenticate', 'Bearer').code(401).send({ error: 'Unauthorized' });
  });

  app.options(HEALTH_PATH, (request, reply) => {
    reply.header('Vary', PREFLIGHT_VARY);
    if (!allowOrigin(request, reply)) return;

    const method = request.headers['access-control-request-method'];
    const headers = request.headers['access-control-request-headers'];
    if (
      method !== 'GET' ||
      typeof headers !== 'string' ||
      headers.trim().toLowerCase() !== 'authorization'
    ) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    return reply
      .header('Access-Control-Allow-Methods', 'GET')
      .header('Access-Control-Allow-Headers', 'Authorization')
      .code(204)
      .send();
  });

  return app;
}
