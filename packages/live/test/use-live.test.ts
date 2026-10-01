/**
 * Tests for the `useLive` browser hook (`@jsails/live/client`).
 *
 * The hook is the only place the browser talks to the live layer, so its
 * contract is exercised end to end against a real in-process Socket.IO server
 * (the shared live fixtures): connect, subscribe, apply a snapshot, apply a change,
 * and start over with a snapshot after a reconnect.
 *
 * `useLive` reads `window.location` only through `socket.io-client`'s default
 * URL, so every case passes an explicit `url` and runs under plain Node.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { io, type Socket } from 'socket.io-client';

import { waitFor } from 'jsails/testing';

import { LIVE_EVENTS, LIVE_PATH } from '../src/wire.js';
import { useLive, type UseLiveResult } from '../src/client/use-live.js';
import {
  ORIGIN,
  startLive as startLiveStack,
  WAIT_MS,
  stopLive,
  type RunningLive,
} from './fixtures.js';

const startLive = () => startLiveStack({ table: 'live_items_hook' });

/** Poll until `predicate` holds, or fail after the wait budget. */
const WAIT_FOR = { timeoutMs: WAIT_MS, intervalMs: 10 };

/**
 * A controllable stand-in for a `socket.io-client` socket.
 *
 * The hook only uses `on`, `emit`, `disconnect`, `connect`, and
 * `removeAllListeners`, so the fake records listeners and lets a test drive
 * `connect` and server messages directly. This is how the reconnect decision is
 * tested without a real transport drop, which `socket.io-client` does not
 * expose to the server side.
 */
class FakeSocket {
  readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  readonly emitted: Array<{ event: string; args: unknown[] }> = [];
  disconnected = false;

  on(event: string, listener: (...args: unknown[]) => void): this {
    const existing = this.listeners.get(event);
    if (existing === undefined) {
      this.listeners.set(event, [listener]);
    } else {
      existing.push(listener);
    }
    return this;
  }

  emit(event: string, ...args: unknown[]): this {
    this.emitted.push({ event, args });
    return this;
  }

  disconnect(): this {
    this.disconnected = true;
    return this;
  }

  connect(): this {
    this.disconnected = false;
    return this;
  }

  removeAllListeners(): this {
    this.listeners.clear();
    return this;
  }

  /** Fire the `connect` event, as a real socket does after a handshake. */
  emitConnect(): void {
    for (const listener of this.listeners.get('connect') ?? []) {
      listener();
    }
  }

  /** Fire a server message on the live message event. */
  emitMessage(message: unknown): void {
    for (const listener of this.listeners.get(LIVE_EVENTS.message) ?? []) {
      listener(message);
    }
  }
}

function openHook(running: RunningLive): UseLiveResult {
  return useLive({
    publication: 'live.items',
    collection: 'items',
    url: running.url,
    path: LIVE_PATH,
    // A Node client sends no Origin; the adapter's allowlist requires one.
    extraHeaders: { Origin: ORIGIN },
    // These cases run under plain Node, where the hook is inert by default.
    // An explicit factory is the documented opt-out for a non-browser caller.
    createSocket: (url, options) => io(url, options),
  });
}

describe('useLive', () => {
  it('rejects a missing publication or collection', () => {
    assert.throws(() => useLive({ publication: '', collection: 'items' }), TypeError);
    assert.throws(() => useLive({ publication: 'live.items', collection: '' }), TypeError);
  });

  it('applies the snapshot and reports live', async () => {
    const running = await startLive();
    const hook = openHook(running);
    try {
      await running.Item.create({ name: 'alice', status: 'published' }).save();

      await waitFor(() => hook.status.value === 'live', { ...WAIT_FOR, label: 'status live' });
      await waitFor(() => hook.rows.value.length === 1, { ...WAIT_FOR, label: 'snapshot row' });

      assert.equal(hook.rows.value[0]?.['name'], 'alice');
      assert.equal(hook.error.value, null);
    } finally {
      hook.dispose();
      await stopLive(running);
    }
  });

  it('applies a committed change to the rows signal', async () => {
    const running = await startLive();
    const hook = openHook(running);
    try {
      await waitFor(() => hook.status.value === 'live', { ...WAIT_FOR, label: 'status live' });
      assert.equal(hook.rows.value.length, 0);

      const item = await running.Item.create({ name: 'bob', status: 'published' }).save();
      await waitFor(() => hook.rows.value.length === 1, { ...WAIT_FOR, label: 'inserted row' });
      assert.equal(hook.rows.value[0]?.['id'], item.id);

      item.name = 'bobby';
      await item.save();
      await waitFor(() => hook.rows.value[0]?.['name'] === 'bobby', {
        ...WAIT_FOR,
        label: 'updated row',
      });

      await item.remove();
      await waitFor(() => hook.rows.value.length === 0, { ...WAIT_FOR, label: 'deleted row' });
    } finally {
      hook.dispose();
      await stopLive(running);
    }
  });

  it('subscribes again after a reconnect and replaces the rows with its snapshot', () => {
    const socket = new FakeSocket();
    const hook = useLive({
      publication: 'live.items',
      collection: 'items',
      createSocket: () => socket as unknown as Socket,
    });
    const snapshot = (subscriptionId: string, ...ids: number[]): void =>
      socket.emitMessage({ type: 'snapshot', subscriptionId, rows: ids.map((id) => ({ id })) });
    try {
      socket.emitConnect();
      snapshot('1', 1, 2);
      assert.equal(hook.status.value, 'live');

      // Row 1 was deleted while the client was away.
      socket.emitConnect();
      assert.equal(hook.status.value, 'connecting');
      assert.deepEqual(
        hook.rows.value.map((row) => row['id']),
        [1, 2],
        'the rows stay until the snapshot arrives',
      );
      snapshot('2', 2, 3);
      assert.equal(hook.status.value, 'live');
      assert.deepEqual(
        hook.rows.value.map((row) => row['id']),
        [2, 3],
      );
      const requests = socket.emitted
        .filter((entry) => entry.event === LIVE_EVENTS.subscribe)
        .map((entry) => entry.args[0]);
      const request = { publication: 'live.items', params: {} };
      assert.deepEqual(requests, [request, request]);
    } finally {
      hook.dispose();
    }
  });

  it('is live with a snapshot, not with the acknowledgement of a subscribe', () => {
    const socket = new FakeSocket();
    const hook = useLive({
      publication: 'live.items',
      collection: 'items',
      createSocket: () => socket as unknown as Socket,
    });
    const acknowledge = (response: unknown): void => {
      const last = socket.emitted.findLast((entry) => entry.event === LIVE_EVENTS.subscribe);
      (last?.args[1] as (response: unknown) => void)(response);
    };
    try {
      socket.emitConnect();
      acknowledge({ ok: true });
      assert.equal(hook.status.value, 'connecting');
      acknowledge({ ok: false, error: 'too_many_rows' });
      assert.equal(hook.status.value, 'error');
      assert.equal(hook.error.value, 'too_many_rows');
      socket.emitMessage({ type: 'snapshot', subscriptionId: '1', rows: [] });
      assert.equal(hook.status.value, 'live');
      assert.equal(hook.error.value, null);
    } finally {
      hook.dispose();
    }
  });

  it('surfaces an error message as status and code', () => {
    const socket = new FakeSocket();
    const hook = useLive({
      publication: 'live.items',
      collection: 'items',
      createSocket: () => socket as unknown as Socket,
    });
    try {
      socket.emitConnect();
      socket.emitMessage({ type: 'error', subscriptionId: '1', code: 'unauthorized' });

      assert.equal(hook.status.value, 'error');
      assert.equal(hook.error.value, 'unauthorized');
    } finally {
      hook.dispose();
    }
  });

  it('drops a malformed message instead of applying it', () => {
    const socket = new FakeSocket();
    const hook = useLive({
      publication: 'live.items',
      collection: 'items',
      createSocket: () => socket as unknown as Socket,
    });
    try {
      socket.emitConnect();
      socket.emitMessage({ type: 'change', subscriptionId: '1' });

      assert.equal(hook.rows.value.length, 0);
      assert.equal(hook.status.value, 'connecting');
    } finally {
      hook.dispose();
    }
  });

  it('opens no socket outside a browser', () => {
    // A static export imports the island module to render its markup, so the
    // hook body runs on the server. The default factory must not be reached:
    // `socket.io-client` would connect to nothing, fail, and reschedule a
    // reconnect timer that keeps the build process alive forever.
    assert.equal(typeof window, 'undefined', 'this test must run without a browser');

    const hook = useLive({ publication: 'live.items', collection: 'items' });
    try {
      assert.equal(hook.status.value, 'connecting');
      assert.equal(hook.error.value, null);
      assert.deepEqual(hook.rows.value, []);
      // Nothing was opened, so dispose has nothing to release and must not throw.
      hook.dispose();
      hook.dispose();
      assert.deepEqual(hook.rows.value, []);
    } finally {
      hook.dispose();
    }
  });

  it('dispose is idempotent and clears the rows', async () => {
    const running = await startLive();
    const hook = openHook(running);
    try {
      await running.Item.create({ name: 'carol', status: 'published' }).save();
      await waitFor(() => hook.rows.value.length === 1, { ...WAIT_FOR, label: 'snapshot row' });

      hook.dispose();
      hook.dispose();

      assert.equal(hook.rows.value.length, 0);
    } finally {
      await stopLive(running);
    }
  });
});
