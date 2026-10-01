/**
 * The legacy runtime config (`validateRuntimeConfig`): Valkey URL precedence
 * and scheme, defaults, and the shapes it refuses. Nothing connects and no
 * adapter factory runs.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';

import {
  assertRedisUrl,
  resolveRuntimeValkeyUrl,
  validateRuntimeConfig,
  RuntimeConfigError,
} from '../../src/jobs/runtime-config.js';
import type { JobsRuntimeAdapter } from '../../src/jobs/runtime.js';

const fixturesRoot = mkdtempSync(
  join(fileURLToPath(new URL('..', import.meta.url)), 'runtime-config-fixture-'),
);

after(() => {
  rmSync(fixturesRoot, { recursive: true, force: true });
});

/** A directory holding a `package.json` that names the app `name`. */
function packageDir(dirName: string, name: string): string {
  const dir = join(fixturesRoot, dirName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name }));
  return dir;
}

describe('resolveRuntimeValkeyUrl: precedence', () => {
  it('prefers config.valkeyUrl over env.VALKEY_URL', () => {
    assert.equal(
      resolveRuntimeValkeyUrl({ valkeyUrl: 'redis://a:6379' }, { VALKEY_URL: 'redis://b:6379' }),
      'redis://a:6379',
    );
  });

  it('falls back to env.VALKEY_URL when config.valkeyUrl is absent', () => {
    assert.equal(resolveRuntimeValkeyUrl({}, { VALKEY_URL: 'redis://c:6379' }), 'redis://c:6379');
  });

  it('ignores REDIS_URL; only VALKEY_URL names the connection', () => {
    assert.throws(
      () => resolveRuntimeValkeyUrl({}, { REDIS_URL: 'rediss://d:6379' }),
      /no Valkey URL configured/,
    );
  });

  it('throws a clear error when no URL is configured anywhere', () => {
    assert.throws(() => resolveRuntimeValkeyUrl({}, {}), /no Valkey URL configured/);
  });
});

describe('assertRedisUrl: explicit scheme validation', () => {
  it('accepts redis:// and rediss:// and returns the URL', () => {
    assert.equal(assertRedisUrl('redis://127.0.0.1:6379'), 'redis://127.0.0.1:6379');
    assert.equal(assertRedisUrl('rediss://:pw@host:6380/1'), 'rediss://:pw@host:6380/1');
  });

  it('rejects non-redis schemes', () => {
    assert.throws(() => assertRedisUrl('http://example.com'), /redis:\/\/ or rediss:\/\//);
    assert.throws(() => assertRedisUrl('postgres://x:5432'), /redis:\/\/ or rediss:\/\//);
  });

  it('rejects an empty or malformed URL', () => {
    assert.throws(() => assertRedisUrl(''), /non-empty/);
    assert.throws(() => assertRedisUrl('   '), /non-empty/);
    assert.throws(() => assertRedisUrl('not a url'), /valid redis:\/\/ or rediss:\/\//);
  });

  it('never echoes the URL (which may embed a password) in errors', () => {
    assert.throws(
      () => assertRedisUrl('http://user:supersecret-password@example.com'),
      (error: unknown) => {
        assert.ok(error instanceof RuntimeConfigError);
        assert.doesNotMatch(error.message, /supersecret-password/);
        return true;
      },
    );
  });
});

// ---------------------------------------------------------------------------
// config shape validation (registry never executed, adapter never constructed)
// ---------------------------------------------------------------------------

/** A minimal custom adapter that satisfies the contract but never connects. */
function customAdapter(): JobsRuntimeAdapter {
  return {
    name: 'custom',
    createProducer: () => ({
      dispatch: async () => undefined,
      close: async () => undefined,
    }),
    createWorker: () => ({ close: async () => undefined }),
  };
}

describe('validateRuntimeConfig', () => {
  it('validates the registry without executing handlers, selecting the builtin adapter', () => {
    let executed = false;
    const resolved = validateRuntimeConfig(
      {
        registry: {
          ping: {
            schema: {},
            handler: async () => {
              executed = true;
            },
          },
        },
        valkeyUrl: 'redis://127.0.0.1:6379',
      },
      {},
      packageDir('validate-defaults', 'shop'),
    );
    assert.equal(resolved.valkeyUrl, 'redis://127.0.0.1:6379');
    assert.equal(resolved.adapter.name, 'bullmq');
    assert.equal(resolved.queueName, 'default');
    // No NODE_ENV runs in the production mode, as a plugin's setup sees it.
    assert.equal(resolved.prefix, 'shop:production');
    assert.equal(resolved.concurrency, 1);
    assert.deepEqual(resolved.schedules, []);
    assert.equal(executed, false, 'a handler must never run during validation');
  });

  it('defaults the prefix per app and mode, so neither shares a queue', () => {
    const raw = { registry: {}, valkeyUrl: 'redis://127.0.0.1:6379' };
    const shop = packageDir('prefix-shop', '@acme/shop');
    const blog = packageDir('prefix-blog', 'blog');
    const nested = join(shop, 'config', 'jobs');
    mkdirSync(nested, { recursive: true });

    const prefixes = [
      validateRuntimeConfig(raw, { NODE_ENV: 'production' }, shop).prefix,
      validateRuntimeConfig(raw, { NODE_ENV: 'development' }, shop).prefix,
      validateRuntimeConfig(raw, { NODE_ENV: 'production' }, blog).prefix,
      validateRuntimeConfig(raw, { NODE_ENV: 'production' }, nested).prefix,
    ];
    assert.deepEqual(prefixes, [
      'acme-shop:production',
      'acme-shop:development',
      'blog:production',
      'acme-shop:production',
    ]);
    assert.ok(!prefixes.includes('bull'));
    assert.equal(
      validateRuntimeConfig({ ...raw, prefix: 'explicit' }, { NODE_ENV: 'production' }, shop)
        .prefix,
      'explicit',
    );
  });

  it('rejects a config that is not an object', () => {
    assert.throws(() => validateRuntimeConfig('nope', {}), /default-export an object/);
    assert.throws(() => validateRuntimeConfig(null, {}), /default-export an object/);
  });

  it('rejects a missing or structurally invalid registry', () => {
    assert.throws(
      () => validateRuntimeConfig({ valkeyUrl: 'redis://h:6379' }, {}),
      /config\.registry must be an object/,
    );
    assert.throws(
      () =>
        validateRuntimeConfig(
          { registry: { broken: { schema: {}, handler: undefined } }, valkeyUrl: 'redis://h:6379' },
          {},
        ),
      /must define a schema and a handler/,
    );
  });

  it('applies queueName/prefix/concurrency defaults and validates overrides', () => {
    const resolved = validateRuntimeConfig(
      {
        registry: { p: { schema: {}, handler: async () => {} } },
        valkeyUrl: 'redis://h:6379',
        queueName: 'mailer',
        prefix: 'custom',
        concurrency: 3,
      },
      {},
    );
    assert.equal(resolved.queueName, 'mailer');
    assert.equal(resolved.prefix, 'custom');
    assert.equal(resolved.concurrency, 3);

    assert.throws(
      () =>
        validateRuntimeConfig(
          {
            registry: { p: { schema: {}, handler: async () => {} } },
            valkeyUrl: 'redis://h',
            concurrency: 0,
          },
          {},
        ),
      /positive integer/,
    );
  });

  it('requires schedules to be an array when present', () => {
    assert.throws(
      () =>
        validateRuntimeConfig(
          {
            registry: { p: { schema: {}, handler: async () => {} } },
            valkeyUrl: 'redis://h',
            schedules: {},
          },
          {},
        ),
      /config\.schedules must be an array/,
    );
  });

  it('preserves a custom adapter identity and requires no URL', () => {
    const adapter = customAdapter();
    const resolved = validateRuntimeConfig(
      {
        registry: { p: { schema: {}, handler: async () => {} } },
        adapter,
      },
      {},
    );

    assert.equal(resolved.adapter, adapter, 'the custom adapter identity is preserved');
    assert.equal(resolved.valkeyUrl, undefined, 'a custom adapter resolves no URL');
  });

  it('does not read or validate a URL when a custom adapter is supplied', () => {
    const adapter = customAdapter();
    // A poison URL that would fail builtin validation is ignored entirely.
    const resolved = validateRuntimeConfig(
      {
        registry: { p: { schema: {}, handler: async () => {} } },
        adapter,
        valkeyUrl: 'http://user:sup3rsecret@example.com',
      },
      {},
    );

    assert.equal(resolved.adapter, adapter);
    assert.equal(resolved.valkeyUrl, undefined);
  });

  it('rejects a malformed adapter without invoking its factories', () => {
    let created = false;
    const makeRegistry = () => ({
      p: {
        schema: {},
        handler: async () => {
          created = true;
        },
      },
    });

    assert.throws(
      () => validateRuntimeConfig({ registry: makeRegistry(), adapter: null }, {}),
      /config\.adapter is invalid/,
    );
    assert.throws(
      () => validateRuntimeConfig({ registry: makeRegistry(), adapter: {} }, {}),
      /non-empty name/,
    );
    assert.throws(
      () =>
        validateRuntimeConfig(
          { registry: makeRegistry(), adapter: { name: 'x', createWorker: () => undefined } },
          {},
        ),
      /createProducer/,
    );
    assert.throws(
      () =>
        validateRuntimeConfig(
          { registry: makeRegistry(), adapter: { name: 'x', createProducer: () => undefined } },
          {},
        ),
      /createWorker/,
    );
    assert.throws(
      () =>
        validateRuntimeConfig(
          {
            registry: makeRegistry(),
            adapter: {
              name: 'x',
              createProducer: () => undefined,
              createWorker: () => undefined,
              upsertSchedules: 1,
            },
          },
          {},
        ),
      /upsertSchedules/,
    );

    assert.equal(created, false, 'adapter factories must never run during validation');
  });
});
