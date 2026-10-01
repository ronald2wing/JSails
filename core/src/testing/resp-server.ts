/**
 * A minimal Redis-protocol peer (`jsails/testing`).
 *
 * {@link respServer} stands in for Valkey where a test needs a real client
 * connection but no data: it answers the handshake ioredis sends on connect
 * (`HELLO`, `CLIENT ...`, `INFO`) so a client becomes ready, answers `PING`
 * and `SUBSCRIBE`, and acknowledges every other command with `+OK`. Like the
 * server, it speaks the protocol `HELLO` negotiates: after `HELLO 3` its
 * `HELLO` reply is a map and a subscription is confirmed with a push frame,
 * which a RESP3 client (ioredis' default) accepts as nothing else. It can also
 * reset the connection the moment a chosen command arrives, or never answer
 * it: the reset, or the silence, that lands mid-command on a connection that
 * is already in use ({@link blackholeServer} covers a peer that never answers
 * at all). Bound to loopback on an ephemeral port, so tests run in parallel.
 */

import { createServer, type Socket } from 'node:net';

/**
 * A running {@link respServer}.
 *
 * @public
 */
export interface RespServer {
  /** `redis://127.0.0.1:<port>`. */
  readonly url: string;
  /** Command names received, upper-cased, in order. */
  readonly received: readonly string[];
  /** Destroy every open connection and stop listening. */
  close(): Promise<void>;
}

/**
 * What {@link respServer} does with the named commands.
 *
 * @public
 */
export interface RespServerOptions {
  /** Reset the connection when one of these arrives. */
  readonly resetOn?: readonly string[];
  /** Reset the connection the first time one of these arrives, then answer it. */
  readonly resetFirst?: readonly string[];
  /** Never answer these (later commands on the connection still queue behind). */
  readonly silentOn?: readonly string[];
}

/** Split complete RESP arrays off the front of `buffer`. */
function takeCommands(buffer: string): { commands: string[][]; rest: string } {
  const commands: string[][] = [];
  let rest = buffer;
  for (;;) {
    if (!rest.startsWith('*')) return { commands, rest };
    const header = rest.indexOf('\r\n');
    if (header === -1) return { commands, rest };
    const count = Number(rest.slice(1, header));
    let offset = header + 2;
    const parts: string[] = [];
    for (let index = 0; index < count; index += 1) {
      const lengthEnd = rest.indexOf('\r\n', offset);
      if (lengthEnd === -1) return { commands, rest };
      const length = Number(rest.slice(offset + 1, lengthEnd));
      const start = lengthEnd + 2;
      if (rest.length < start + length + 2) return { commands, rest };
      parts.push(rest.slice(start, start + length));
      offset = start + length + 2;
    }
    commands.push(parts);
    rest = rest.slice(offset);
  }
}

function bulk(value: string): string {
  return `$${Buffer.byteLength(value)}\r\n${value}\r\n`;
}

/** The RESP versions `HELLO` can select. */
type Protocol = 2 | 3;

/** The server version both `HELLO` and `INFO` report. */
const SERVER_VERSION = '7.2.0';

/** The `HELLO` reply: a map under RESP3, a flat key/value array under RESP2. */
function hello(protocol: Protocol): string {
  const fields: [string, string][] = [
    ['server', bulk('redis')],
    ['version', bulk(SERVER_VERSION)],
    ['proto', `:${protocol}\r\n`],
    ['id', ':1\r\n'],
    ['mode', bulk('standalone')],
    ['role', bulk('master')],
    ['modules', '*0\r\n'],
  ];
  const head = protocol === 3 ? `%${fields.length}\r\n` : `*${fields.length * 2}\r\n`;
  return head + fields.map(([key, value]) => bulk(key) + value).join('');
}

/** A connection's reply to one command, and the protocol it speaks after it. */
function reply(
  command: string,
  args: readonly string[],
  protocol: Protocol,
): { text: string; protocol: Protocol } {
  if (command === 'HELLO') {
    const requested = args[0] ?? String(protocol);
    if (requested !== '2' && requested !== '3') {
      return { text: '-NOPROTO unsupported protocol version\r\n', protocol };
    }
    const next: Protocol = requested === '3' ? 3 : 2;
    return { text: hello(next), protocol: next };
  }
  if (command === 'SUBSCRIBE') {
    const frame = protocol === 3 ? '>3' : '*3';
    const text = args
      .map((channel, index) => `${frame}\r\n${bulk('subscribe')}${bulk(channel)}:${index + 1}\r\n`)
      .join('');
    return { text, protocol };
  }
  if (command === 'INFO') {
    return { text: bulk(`# Server\r\nredis_version:${SERVER_VERSION}\r\nloading:0\r\n`), protocol };
  }
  if (command === 'PING') return { text: '+PONG\r\n', protocol };
  return { text: '+OK\r\n', protocol };
}

/**
 * Start a {@link RespServer}; `close()` it in the test's `after`.
 *
 * @public
 */
export async function respServer(options: RespServerOptions = {}): Promise<RespServer> {
  const resetOn = new Set((options.resetOn ?? []).map((name) => name.toUpperCase()));
  const silentOn = new Set((options.silentOn ?? []).map((name) => name.toUpperCase()));
  const resetFirst = new Set((options.resetFirst ?? []).map((name) => name.toUpperCase()));
  const received: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    let buffer = '';
    let protocol: Protocol = 2;
    socket.on('close', () => sockets.delete(socket));
    // A reset is the end this peer exists to produce, not a failure.
    socket.on('error', () => sockets.delete(socket));
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const { commands, rest } = takeCommands(buffer);
      buffer = rest;
      for (const parts of commands) {
        const name = (parts[0] ?? '').toUpperCase();
        received.push(name);
        if (resetOn.has(name) || resetFirst.delete(name)) {
          socket.resetAndDestroy();
          return;
        }
        if (!silentOn.has(name)) {
          const answer = reply(name, parts.slice(1), protocol);
          protocol = answer.protocol;
          socket.write(answer.text);
        }
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    server.close();
    throw new Error('resp server has no TCP address');
  }
  return {
    url: `redis://127.0.0.1:${address.port}`,
    received,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        sockets.clear();
        server.close(() => resolve());
      }),
  };
}
