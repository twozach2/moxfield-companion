import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHealthApp } from '../src/health.mjs';

const ORIGIN = 'tauri://localhost';
const TOKEN = 'a'.repeat(32);
const SQLITE_VERSION = '3.50.0';

function healthApp(t, origin = ORIGIN) {
  const app = createHealthApp({ origin, token: TOKEN, sqliteVersion: SQLITE_VERSION });
  t.after(() => app.close());
  return app;
}

test('health requires both the configured native origin and the exact bearer credential', async (t) => {
  const app = healthApp(t);
  const authorization = `Bearer ${TOKEN}`;
  const ready = await app.inject({ url: '/healthz', headers: { origin: ORIGIN, authorization } });
  assert.equal(ready.statusCode, 200);
  assert.equal(ready.headers['access-control-allow-origin'], ORIGIN);
  assert.equal(ready.headers['cache-control'], 'no-store');
  assert.deepEqual(ready.json(), { ok: true, sqliteVersion: SQLITE_VERSION });

  for (const origin of [undefined, 'null', 'http://tauri.localhost', `${ORIGIN}.example`]) {
    const response = await app.inject({
      url: '/healthz',
      headers: origin === undefined ? { authorization } : { origin, authorization },
    });
    assert.equal(response.statusCode, 403);
    assert.equal(response.headers['access-control-allow-origin'], undefined);
    assert.deepEqual(response.json(), { error: 'Forbidden' });
  }

  for (const credential of [undefined, `Bearer ${'b'.repeat(32)}`, `Bearer ${TOKEN}a`]) {
    const response = await app.inject({
      url: '/healthz',
      headers:
        credential === undefined
          ? { origin: ORIGIN }
          : { origin: ORIGIN, authorization: credential },
    });
    assert.equal(response.statusCode, 401);
    assert.equal(response.headers['access-control-allow-origin'], ORIGIN);
    assert.deepEqual(response.json(), { error: 'Unauthorized' });
  }
});

test('native browser preflight allows only the authorized health request shape', async (t) => {
  const origin = 'http://tauri.localhost';
  const app = healthApp(t, origin);
  const headers = {
    origin,
    'access-control-request-method': 'GET',
    'access-control-request-headers': 'authorization',
  };
  const allowed = await app.inject({ method: 'OPTIONS', url: '/healthz', headers });
  assert.equal(allowed.statusCode, 204);
  assert.equal(allowed.headers['access-control-allow-origin'], origin);
  assert.equal(allowed.headers['access-control-allow-methods'], 'GET');
  assert.equal(allowed.headers['access-control-allow-headers'], 'Authorization');
  assert.equal(allowed.body, '');

  for (const override of [
    { origin: ORIGIN },
    { 'access-control-request-method': 'POST' },
    { 'access-control-request-headers': 'authorization, x-example' },
  ]) {
    const rejected = await app.inject({
      method: 'OPTIONS',
      url: '/healthz',
      headers: { ...headers, ...override },
    });
    assert.equal(rejected.statusCode, 403);
    assert.equal(rejected.headers['access-control-allow-methods'], undefined);
    assert.equal(rejected.headers['access-control-allow-headers'], undefined);
  }
});

test('health fails closed on invalid desktop configuration', () => {
  assert.throws(
    () => createHealthApp({ token: TOKEN, sqliteVersion: SQLITE_VERSION }),
    /COMPANION_DESKTOP_ORIGIN/,
  );
  for (const token of [undefined, 'short', `${TOKEN}\n`]) {
    assert.throws(
      () => createHealthApp({ origin: ORIGIN, token, sqliteVersion: SQLITE_VERSION }),
      /COMPANION_DESKTOP_TOKEN/,
    );
  }
});
