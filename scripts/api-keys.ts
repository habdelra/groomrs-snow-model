// API key administration for mise's key:* tasks. Talks to the database with
// the same DATABASE_URL / PG* settings as the service.
//
//   create --name <who> --email <email> [--env | --raw] [--stdin]
//   list
//   revoke <id or prefix>
import { readFileSync, writeFileSync, existsSync, chmodSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { closePool, migrateToLatest } from '../src/db.ts';
import { createApiKey, listApiKeys, revokeApiKey } from '../src/api/keys.ts';

const ENV_FILE = '.env';
const ENV_NAME = 'SNOW_MODEL_API_KEY';

// Writes the key to .env (mode 600) as SNOW_MODEL_API_KEY, replacing any
// earlier one, for the local tools, tests and the tunnel's self-check.
function saveToEnv(key: string) {
  const lines = existsSync(ENV_FILE)
    ? readFileSync(ENV_FILE, 'utf8')
        .split('\n')
        .filter((l) => l && !l.startsWith(`${ENV_NAME}=`))
    : [];
  lines.push(`${ENV_NAME}=${key}`);
  writeFileSync(ENV_FILE, lines.join('\n') + '\n', { mode: 0o600 });
  chmodSync(ENV_FILE, 0o600);
}

const [command, ...rest] = process.argv.slice(2);
try {
  await migrateToLatest();
  if (command === 'create') {
    const { values: a } = parseArgs({
      args: rest,
      options: {
        name: { type: 'string' },
        email: { type: 'string' },
        env: { type: 'boolean', default: false },
        stdin: { type: 'boolean', default: false },
        raw: { type: 'boolean', default: false },
      },
    });
    if (!a.name || !a.email)
      throw new Error(
        'usage: key:create --name <who> --email <email> [--env | --raw] [--stdin]',
      );
    const imported = a.stdin ? readFileSync(0, 'utf8').trim() : undefined;
    const { id, key, keyPrefix } = await createApiKey({
      name: a.name,
      email: a.email,
      key: imported,
    });
    if (a.raw) {
      // Only the key, for piping into another tool (boxel keys add --stdin).
      process.stdout.write(key);
      console.error(`created ${keyPrefix}… (${id}) for ${a.name}`);
    } else if (a.env) {
      saveToEnv(key);
      console.log(
        `created ${keyPrefix}… (${id}) for ${a.name}; saved to .env as ${ENV_NAME}, not printed`,
      );
    } else if (imported) {
      console.log(`imported ${keyPrefix}… (${id}) for ${a.name}`);
    } else {
      console.log(`created ${keyPrefix}… (${id}) for ${a.name}`);
      console.log(`key (shown once, only its hash is stored): ${key}`);
    }
  } else if (command === 'list') {
    const keys = await listApiKeys();
    if (keys.length === 0) console.log('no keys');
    for (const k of keys)
      console.log(
        [
          `${k.keyPrefix}…`,
          k.id,
          k.revokedAt ? `revoked ${k.revokedAt.toISOString()}` : 'live',
          `${k.name} <${k.email}>`,
          `created ${k.createdAt.toISOString()}`,
          `last used ${k.lastUsedAt?.toISOString() ?? 'never'}`,
        ].join('  '),
      );
  } else if (command === 'revoke') {
    if (!rest[0]) throw new Error('usage: key:revoke <id or prefix>');
    const k = await revokeApiKey(rest[0]);
    if (!k) throw new Error(`no live key matches ${rest[0]}`);
    console.log(`revoked ${k.keyPrefix}… (${k.id}) for ${k.name} <${k.email}>`);
  } else {
    throw new Error('usage: api-keys.ts create|list|revoke');
  }
} catch (err) {
  console.error(`key: ${(err as Error).message}`);
  process.exitCode = 1;
} finally {
  await closePool();
}
