/**
 * The Valkey rate-limit store against the fake Valkey: the store conformance
 * cases, its scripts' atomicity, its keys under their own prefix, the
 * eviction warning, and how a backend fault surfaces (`cache.unavailable`,
 * which core's limiter answers from its in-process fallback).
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { CacheErrors } from 'jsails/cache';
import { RateLimitErrors } from 'jsails/security';
import { rateLimitStoreConformance } from 'jsails/testing';

import { ValkeyRateLimitStore } from '../src/index.js';
import { RATE_LIMIT_EVICTION_WARNING } from '../src/valkey-rate-limit-store.js';
import { FakeValkeyServer, fakeValkey } from './fake-valkey-client.js';

for (const entry of rateLimitStoreConformance(async () => {
  const { connections } = fakeValkey();
  const store = new ValkeyRateLimitStore({ connections });
  return {
    store,
    close: async () => {
      await store.close();
      await connections.close();
    },
  };
})) {
  test(`ValkeyRateLimitStore conformance (fake Valkey): ${entry.name}`, () => entry.run());
}

const ENTRY = { key: 'rl:login:60000:abc', limit: 2, windowMs: 60_000, cost: 1 };

test('keys live under the app prefix and their own segment, and expire with their debt', async () => {
  const { connections, server } = fakeValkey();
  try {
    const store = new ValkeyRateLimitStore({ connections });
    await store.consume([ENTRY], Date.now());
    const key = `${connections.prefix}:ratelimit:${ENTRY.key}`;
    assert.deepEqual(server.liveKeys(), [key]);
    const ttl = server.ttlOf(key) ?? 0;
    assert.ok(ttl > 0 && ttl <= 30_000, 'one emission interval of debt');
  } finally {
    await connections.close();
  }
});

test('a denied call writes nothing and a check entry is never written', async () => {
  const { connections, server } = fakeValkey();
  try {
    const store = new ValkeyRateLimitStore({ connections, prefix: 'app:rl' });
    const now = Date.now();
    const decision = await store.consume([{ ...ENTRY, key: 'probe', check: true }], now);
    assert.equal(decision.allowed, true);
    assert.deepEqual(server.liveKeys(), []);
    await store.consume([ENTRY, ENTRY], now);
    const before = server.read('app:rl:' + ENTRY.key)?.toString();
    assert.equal((await store.consume([ENTRY], now)).allowed, true);
    assert.equal((await store.consume([ENTRY], now)).allowed, false);
    assert.notEqual(server.read('app:rl:' + ENTRY.key)?.toString(), before);
  } finally {
    await connections.close();
  }
});

test('warns once when the server may evict keys', async () => {
  const server = new FakeValkeyServer();
  server.maxmemoryPolicy = 'allkeys-lru';
  const { connections } = fakeValkey({ server });
  const warnings: string[] = [];
  try {
    const store = new ValkeyRateLimitStore({
      connections,
      onWarning: (message) => warnings.push(message),
    });
    await store.consume([ENTRY], Date.now());
    await store.consume([ENTRY], Date.now());
    assert.deepEqual(warnings, [RATE_LIMIT_EVICTION_WARNING]);
  } finally {
    await connections.close();
  }
});

test('a backend fault is cache.unavailable and a closed store refuses value-free', async () => {
  const { connections, server } = fakeValkey();
  try {
    const store = new ValkeyRateLimitStore({ connections });
    await store.consume([ENTRY], Date.now());
    server.failWith = new Error('connection reset');
    await assert.rejects(store.consume([ENTRY], Date.now()), (error: unknown) =>
      CacheErrors.is(error, 'unavailable'),
    );
    server.failWith = undefined;
    await assert.rejects(store.reset(['']), (error: unknown) =>
      RateLimitErrors.is(error, 'invalid_entry'),
    );
    await store.close();
    await assert.rejects(store.penalize([ENTRY], Date.now()), (error: unknown) =>
      CacheErrors.is(error, 'closed'),
    );
  } finally {
    await connections.close();
  }
});
