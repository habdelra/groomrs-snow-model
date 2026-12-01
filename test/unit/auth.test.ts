import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { parseApiKeys, registerAuth } from '../../src/api/auth.ts';

async function app(keys: string[]) {
  const a = Fastify();
  registerAuth(a, keys);
  a.get('/health/live', async () => ({ ok: true }));
  a.get('/health', async () => ({ ok: true }));
  a.get('/v1/resorts', async () => ({ resorts: [] }));
  await a.ready();
  return a;
}

test('parseApiKeys splits on commas and drops blanks', () => {
  assert.deepEqual(parseApiKeys(undefined), []);
  assert.deepEqual(parseApiKeys(''), []);
  assert.deepEqual(parseApiKeys(' a , ,b,'), ['a', 'b']);
});

test('with no keys configured every route is open', async () => {
  const a = await app([]);
  assert.equal((await a.inject('/v1/resorts')).statusCode, 200);
});

test('with keys configured a request needs a valid bearer key', async () => {
  const a = await app(['old-key', 'new-key']);

  const none = await a.inject('/v1/resorts');
  assert.equal(none.statusCode, 401);
  assert.equal(none.headers['www-authenticate'], 'Bearer');
  assert.equal(none.json().error, 'unauthorized');

  const wrong = await a.inject({
    url: '/v1/resorts',
    headers: { authorization: 'Bearer nope' },
  });
  assert.equal(wrong.statusCode, 401);
  assert.equal(wrong.json().message, 'the API key is not valid');

  // A prefix of a valid key is not a valid key.
  const prefix = await a.inject({
    url: '/v1/resorts',
    headers: { authorization: 'Bearer new-' },
  });
  assert.equal(prefix.statusCode, 401);

  // The key is not accepted outside the Authorization header.
  const query = await a.inject('/v1/resorts?key=new-key');
  assert.equal(query.statusCode, 401);

  for (const key of ['old-key', 'new-key']) {
    const ok = await a.inject({
      url: '/v1/resorts',
      headers: { authorization: `Bearer ${key}` },
    });
    assert.equal(ok.statusCode, 200, key);
  }
  const lower = await a.inject({
    url: '/v1/resorts',
    headers: { authorization: 'bearer new-key' },
  });
  assert.equal(lower.statusCode, 200);
});

test('only the liveness probe is open when keys are configured', async () => {
  const a = await app(['k']);
  assert.equal((await a.inject('/health/live')).statusCode, 200);
  assert.equal((await a.inject('/health/live?x=1')).statusCode, 200);
  assert.equal((await a.inject('/health')).statusCode, 401);
});
