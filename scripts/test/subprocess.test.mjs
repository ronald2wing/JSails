/**
 * Tests for the platform part of `scripts/subprocess.mjs`: `spawnable` runs npm
 * as `node <npm-cli.js>` on Windows (no shell to re-split arguments), and
 * `windowsNpmCli` finds npm's entry through `npm_execpath` (npm's or npx's,
 * never another package manager's) or beside `node.exe`; and aborting a run
 * stops every process the child started, not the child alone.
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { npm, run, spawnable, windowsNpmCli } from '../subprocess.mjs';

const NODE = 'C:\\Program Files\\nodejs\\node.exe';
const BUNDLED = 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js';
const only =
  (...files) =>
  (path) =>
    files.includes(path);

describe('spawnable', () => {
  it('returns every command unchanged on POSIX', () => {
    assert.deepEqual(spawnable(npm, ['ci'], { platform: 'linux', env: {} }), [npm, ['ci']]);
    assert.deepEqual(spawnable('git', ['status'], { platform: 'darwin', env: {} }), [
      'git',
      ['status'],
    ]);
  });

  it('runs npm with this Node and npm-cli.js on Windows, other commands unchanged', () => {
    const [command, args] = spawnable(npm, ['run', 'build', 'a b$c'], {
      platform: 'win32',
      env: {},
    });
    assert.equal(command, process.execPath);
    assert.deepEqual(args.slice(1), ['run', 'build', 'a b$c']);
    assert.match(args[0], /npm-cli\.js$/);
    assert.deepEqual(spawnable('git', ['status'], { platform: 'win32', env: {} }), [
      'git',
      ['status'],
    ]);
  });
});

describe('windowsNpmCli', () => {
  it('prefers the npm-cli.js npm exported', () => {
    const cli = 'D:\\npm\\bin\\npm-cli.js';
    assert.equal(
      windowsNpmCli({ npm_execpath: cli }, { execPath: NODE, exists: only(cli, BUNDLED) }),
      cli,
    );
  });

  it('takes npm-cli.js beside npx-cli.js under npx', () => {
    assert.equal(
      windowsNpmCli(
        { npm_execpath: 'D:\\npm\\bin\\npx-cli.js' },
        { execPath: NODE, exists: only('D:\\npm\\bin\\npm-cli.js') },
      ),
      'D:\\npm\\bin\\npm-cli.js',
    );
  });

  it("ignores another package manager's entry and a missing file", () => {
    for (const npmExecpath of ['C:\\yarn\\bin\\yarn.js', 'C:\\gone\\npm-cli.js']) {
      assert.equal(
        windowsNpmCli({ npm_execpath: npmExecpath }, { execPath: NODE, exists: only(BUNDLED) }),
        BUNDLED,
      );
    }
  });
});

/** How long a step of the abort test may take: far beyond a loaded runner. */
const STEP_LIMIT_MS = 60_000;

/** Fails with `message` when `promise` has not settled within the step limit. */
async function settled(promise, message) {
  const timer = new AbortController();
  try {
    return await Promise.race([
      promise,
      delay(STEP_LIMIT_MS, undefined, { signal: timer.signal }).then(() => assert.fail(message)),
    ]);
  } finally {
    timer.abort();
  }
}

describe('run with an abort signal', () => {
  it('stops the processes a child started, not the child alone', async (t) => {
    // The grandchild holds a connection to this process for as long as it runs,
    // so that it runs and that it ended are events here, whatever a loaded
    // runner needs to start a process or to end its tree.
    const server = createServer();
    const sockets = new Set();
    server.on('connection', (socket) => {
      sockets.add(socket);
      // A killed peer resets its connection on Windows; `close` follows.
      socket.on('error', () => socket.destroy());
      socket.resume();
    });
    t.after(() => {
      // A grandchild that was left running exits with its connection.
      for (const socket of sockets) socket.destroy();
      server.close();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');

    const grandchild = `require('node:net').connect(${server.address().port}, '127.0.0.1').resume().on('close', () => process.exit(0));`;
    // A parent that starts a grandchild and does not pass a termination on, as
    // dash does with `sh -c` and cmd.exe with the scripts npm runs. On Windows
    // Node ends an attached child with its parent, which cmd.exe does not, so
    // the grandchild is detached there; only the tree kill reaches it.
    const options = { stdio: 'ignore', detached: process.platform === 'win32' };
    const parent = `const c = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], ${JSON.stringify(options)}); c.on('exit', () => process.exit(0));`;
    const start = async (signal) => {
      const connection = once(server, 'connection');
      const outcome = run(process.execPath, ['-e', parent], { signal, capture: true });
      const [socket] = await settled(connection, 'the grandchild did not run');
      const ended = new Promise((resolve) => socket.once('close', resolve));
      return { socket, ended, outcome };
    };

    // Control: left alone, the grandchild runs until this process lets it go,
    // and its parent until then.
    const control = await start(undefined);
    control.socket.end();
    const { code, signal } = await settled(control.outcome, 'the parent did not exit');
    assert.deepEqual({ code, signal }, { code: 0, signal: null });

    const controller = new AbortController();
    const aborted = await start(controller.signal);
    assert.equal(aborted.socket.closed, false, 'the grandchild ended before the abort');
    controller.abort();
    const stopped = await settled(aborted.outcome, 'the aborted child did not end');
    assert.deepEqual(
      { code: stopped.code, signal: stopped.signal },
      { code: null, signal: 'SIGTERM' },
    );
    await settled(aborted.ended, 'the grandchild outlived the aborted child');
  });
});
