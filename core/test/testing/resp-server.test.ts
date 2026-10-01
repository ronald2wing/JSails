/**
 * Tests for `respServer` (`jsails/testing`): each connection speaks the RESP
 * version its `HELLO` selects, so `HELLO 3` gets a map and later subscriptions
 * are confirmed with push frames, a connection without `HELLO` (or after
 * `HELLO 2`) gets RESP2 arrays, and an unknown version is refused with
 * `NOPROTO` without changing the protocol. A real client completes the RESP3
 * handshake and subscribes.
 */

import assert from 'node:assert/strict';
import { connect, type Socket } from 'node:net';
import { describe, it } from 'node:test';

import { respServer, settlesWithin } from '../../src/testing/index.js';
import { createValkeyConnections } from '../../src/valkey/connections.js';

function open(url: string): Promise<Socket> {
  const { port } = new URL(url);
  return new Promise((resolve, reject) => {
    const socket = connect(Number(port), '127.0.0.1', () => resolve(socket));
    socket.once('error', reject);
  });
}

function encode(parts: readonly string[]): string {
  return `*${parts.length}\r\n${parts.map((part) => `$${Buffer.byteLength(part)}\r\n${part}\r\n`).join('')}`;
}

/** Send one command and read exactly `length` bytes of reply. */
function exchange(socket: Socket, parts: readonly string[], length: number): Promise<string> {
  const reply = new Promise<string>((resolve) => {
    let received = '';
    const onData = (chunk: Buffer): void => {
      received += chunk.toString('utf8');
      if (received.length >= length) {
        socket.off('data', onData);
        resolve(received);
      }
    };
    socket.on('data', onData);
  });
  socket.write(encode(parts));
  return settlesWithin(reply, 5000, `the reply to ${parts[0] ?? ''}`);
}

const HELLO_FIELDS =
  '$6\r\nserver\r\n$5\r\nredis\r\n' +
  '$7\r\nversion\r\n$5\r\n7.2.0\r\n' +
  '$5\r\nproto\r\n:P\r\n' +
  '$2\r\nid\r\n:1\r\n' +
  '$4\r\nmode\r\n$10\r\nstandalone\r\n' +
  '$4\r\nrole\r\n$6\r\nmaster\r\n' +
  '$7\r\nmodules\r\n*0\r\n';

const SUBSCRIBED = '\r\n$9\r\nsubscribe\r\n$4\r\nnews\r\n:1\r\n';

describe('respServer', () => {
  it('answers HELLO 3 with a map and confirms a subscription with a push frame', async (t) => {
    const server = await respServer();
    t.after(() => server.close());
    const socket = await open(server.url);
    t.after(() => socket.destroy());
    const hello = `%7\r\n${HELLO_FIELDS.replace(':P', ':3')}`;
    assert.equal(await exchange(socket, ['HELLO', '3'], hello.length), hello);
    const push = `>3${SUBSCRIBED}`;
    assert.equal(await exchange(socket, ['SUBSCRIBE', 'news'], push.length), push);
  });

  it('speaks RESP2 without HELLO and after HELLO 2', async (t) => {
    const server = await respServer();
    t.after(() => server.close());
    const plain = await open(server.url);
    t.after(() => plain.destroy());
    const array = `*3${SUBSCRIBED}`;
    assert.equal(await exchange(plain, ['SUBSCRIBE', 'news'], array.length), array);

    const negotiated = await open(server.url);
    t.after(() => negotiated.destroy());
    const hello = `*14\r\n${HELLO_FIELDS.replace(':P', ':2')}`;
    assert.equal(await exchange(negotiated, ['HELLO', '2'], hello.length), hello);
    assert.equal(await exchange(negotiated, ['SUBSCRIBE', 'news'], array.length), array);
  });

  it('refuses an unknown protocol version and keeps speaking the current one', async (t) => {
    const server = await respServer();
    t.after(() => server.close());
    const socket = await open(server.url);
    t.after(() => socket.destroy());
    const refusal = '-NOPROTO unsupported protocol version\r\n';
    assert.equal(await exchange(socket, ['HELLO', '4'], refusal.length), refusal);
    const array = `*3${SUBSCRIBED}`;
    assert.equal(await exchange(socket, ['SUBSCRIBE', 'news'], array.length), array);
    assert.deepEqual(server.received, ['HELLO', 'SUBSCRIBE']);
  });

  it('lets a client complete the RESP3 handshake and subscribe', async (t) => {
    const server = await respServer();
    t.after(() => server.close());
    const connections = createValkeyConnections(server.url, {
      appPrefix: 'test-app:test',
      name: 'test',
    });
    t.after(() => connections.close());
    const client = await connections.shared('subscriber');
    assert.equal(await settlesWithin(client.subscribe('news'), 5000, 'a SUBSCRIBE'), 1);
    assert.equal(server.received[0], 'HELLO');
    assert.ok(server.received.includes('SUBSCRIBE'));
  });
});
