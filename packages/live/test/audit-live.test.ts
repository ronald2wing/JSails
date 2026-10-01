/**
 * Audit regressions for live (CNT-01): each test states the correct behaviour
 * for one audited defect.
 *
 * The Valkey timeout probe runs in a child process: a client with no timeout
 * against a silent peer reconnects forever, and that loop must not outlive the
 * probe inside the test process.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';

import { query } from 'jsails/database';
import { DEFAULT_VALKEY_TIMEOUTS } from 'jsails/plugin-sdk';
import { auditCase, blackholeServer, deferred, waitFor } from 'jsails/testing';

import { openClient, startLive, stopLive, subscribe, WAIT_MS } from './fixtures.js';

test(
  ...auditCase(
    'live/resnapshot-single-flight',
    'oversized changes re-snapshot a subscription one at a time',
  ),
  async (t) => {
    const running = await startLive({
      table: 'audit_live_resnapshot',
      socket: { maxChangeBytes: 64 },
    });
    const client = await openClient(running.port);
    t.after(async () => {
      client.socket.disconnect();
      await stopLive(running);
    });
    const keys: number[] = [];
    for (let index = 0; index < 8; index += 1) {
      const item = await running.Item.create({
        name: `oversized-${index}-${'x'.repeat(80)}`,
      }).save();
      keys.push(item.id);
    }
    const ack = await subscribe(client.socket, 'live.items');
    assert.equal(ack.ok, true);
    await client.next((message) => message.type === 'snapshot');

    // Each statement the service runs, held until the burst is in.
    const prototype = Object.getPrototypeOf(query(running.Item).builder) as {
      getMany: (this: unknown) => Promise<unknown[]>;
    };
    const real = prototype.getMany;
    t.after(() => {
      prototype.getMany = real;
    });
    const gate = deferred();
    let active = 0;
    let peak = 0;
    let reads = 0;
    prototype.getMany = async function (this: unknown) {
      reads += 1;
      active += 1;
      peak = Math.max(peak, active);
      try {
        await gate.promise;
        return await real.call(this);
      } finally {
        active -= 1;
      }
    };
    // Back to back, each change reaches the subscription oversized.
    for (const key of keys) {
      await running.live.feed.publish([
        { collection: 'audit_live_resnapshot', op: 'upsert', key: [key] },
      ]);
    }
    const before = client.messages.length;
    gate.resolve();
    await waitFor(() => client.messages.length > before && active === 0, {
      timeoutMs: WAIT_MS,
      label: 'the re-snapshot',
    });
    assert.equal(client.messages.at(-1)?.type, 'snapshot');
    assert.equal(peak, 1, `${peak} snapshot queries ran at once for one subscription`);
    // The first change's probe and reload, then one of each for all that arrived
    // meanwhile.
    assert.equal(reads, 4);
  },
);

/**
 * The window the change feed has to fail in: the provider's default connect
 * deadline, plus a margin for a loaded test run.
 */
const PROBE_WINDOW_MS = DEFAULT_VALKEY_TIMEOUTS.connectMs + 2000;

/** Run `createValkeyChangeFeed` against `url` in a child; report how it ended within the window. */
function probeChangeFeed(url: string): Promise<string> {
  const moduleUrl = new URL('../src/valkey-change-feed.js', import.meta.url).href;
  const sdkUrl = import.meta.resolve('jsails/plugin-sdk');
  const script = `
    const { createValkeyChangeFeed } = await import(${JSON.stringify(moduleUrl)});
    const { createValkeyConnections } = await import(${JSON.stringify(sdkUrl)});
    setTimeout(() => { process.stdout.write('pending'); process.exit(0); }, ${PROBE_WINDOW_MS});
    const connections = createValkeyConnections(${JSON.stringify(url)}, {
      appPrefix: 'app:test',
      name: 'audit',
    });
    try {
      await createValkeyChangeFeed({ connections, onError() {} });
      process.stdout.write('resolved');
    } catch {
      process.stdout.write('rejected');
    }
    process.exit(0);
  `;
  const env = { ...process.env };
  delete env['NODE_TEST_CONTEXT'];
  delete env['NODE_OPTIONS'];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      output += chunk;
    });
    child.on('error', reject);
    child.on('close', () => resolve(output));
  });
}

test(
  ...auditCase(
    'live/valkey-command-timeout',
    'the Valkey change feed fails within a bounded time against a silent server',
  ),
  async (t) => {
    const blackhole = await blackholeServer();
    t.after(() => blackhole.close());
    const outcome = await probeChangeFeed(blackhole.url('redis'));
    assert.equal(
      outcome,
      'rejected',
      `starting the change feed against a silent Valkey ended as "${outcome}"`,
    );
  },
);
