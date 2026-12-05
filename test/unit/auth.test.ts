import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { registerAuth } from '../../src/api/auth.ts';
import { generateKey, hashKey, KEY_PREFIX } from '../../src/api/keys.ts';

const LIVE = {
  'good-key': {
    id: 'k1',
    name: 'Boxel',
    email: 'b@x.io',
    canAddResorts: false,
  },
};

async function app() {
  const touched: string[] = [];
  const a = Fastify();
  registerAuth(a, {
    findCaller: async (key) => LIVE[key as keyof typeof LIVE] ?? null,
    touch: async (id) => void touched.push(id),
  });
  a.get('/health/live', async () => ({ ok: true }));
  a.get('/health', async () => ({ ok: true }));
  a.get('/v1/resorts', async (req) => ({ caller: req.caller?.name }));
  await a.ready();
  return { a, touched };
}

test('a request without a key is refused', async () => {
  const { a } = await app();
  const res = await a.inject('/v1/resorts');
  assert.equal(res.statusCode, 401);
  assert.equal(res.headers['www-authenticate'], 'Bearer');
  assert.equal(res.json().error, 'unauthorized');
});

test('an unknown key, or a key outside the header, is refused', async () => {
  const { a } = await app();
  const wrong = await a.inject({
    url: '/v1/resorts',
    headers: { authorization: 'Bearer nope' },
  });
  assert.equal(wrong.statusCode, 401);
  assert.equal(wrong.json().message, 'the API key is not valid');
  assert.equal((await a.inject('/v1/resorts?key=good-key')).statusCode, 401);
  const basic = await a.inject({
    url: '/v1/resorts',
    headers: { authorization: 'Basic good-key' },
  });
  assert.equal(basic.statusCode, 401);
});

test('a live key is accepted, attributed and recorded as used', async () => {
  const { a, touched } = await app();
  const ok = await a.inject({
    url: '/v1/resorts',
    headers: { authorization: 'bearer good-key' },
  });
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(ok.json(), { caller: 'Boxel' });
  assert.deepEqual(touched, ['k1']);
});

test('only the liveness probe is open', async () => {
  const { a } = await app();
  assert.equal((await a.inject('/health/live')).statusCode, 200);
  assert.equal((await a.inject('/health/live?x=1')).statusCode, 200);
  assert.equal((await a.inject('/health')).statusCode, 401);
});

test('keys are random, prefixed, and stored only as a SHA-256 hash', () => {
  const k = generateKey();
  assert.ok(k.startsWith(KEY_PREFIX));
  assert.ok(k.length >= 40);
  assert.notEqual(generateKey(), k);
  const h = hashKey(k);
  assert.equal(h.length, 32);
  assert.ok(!h.toString('utf8').includes(k));
});
