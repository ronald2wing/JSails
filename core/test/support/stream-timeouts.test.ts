/**
 * The bounds on a slow byte stream, on a fake clock: an idle read is cut, a
 * trickle is cut, what keeps up is not, and only time spent waiting on the
 * source counts.
 */

import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';

import { withIdleTimeout, withMinThroughput } from '../../src/support/stream-timeouts.js';

class Cut extends Error {}

const timeout = (): Error => new Cut('cut');
const unreported = (): never => assert.fail('nothing was to be reported');
const isCut = (error: unknown): boolean => error instanceof Cut;

/** A stream a test feeds by hand, recording its pulls and its cancellation. */
function source(): {
  readonly stream: ReadableStream<Uint8Array>;
  readonly pulls: () => number;
  readonly cancelled: () => boolean;
  send(bytes: number): void;
  end(): void;
} {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let pulls = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      start(c) {
        controller = c;
      },
      pull() {
        pulls += 1;
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return {
    stream,
    pulls: () => pulls,
    cancelled: () => cancelled,
    send(bytes) {
      if (!cancelled) controller?.enqueue(new Uint8Array(bytes));
    },
    end: () => controller?.close(),
  };
}

/** Let every pending microtask and immediate run. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 3; turn += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function fakeClock(t: TestContext): (ms: number) => void {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  return (ms) => t.mock.timers.tick(ms);
}

describe('withIdleTimeout', () => {
  it('cuts a read that waits for the whole allowance and cancels the source', async (t) => {
    const tick = fakeClock(t);
    const input = source();
    const reader = withIdleTimeout(input.stream, {
      idleMs: 1000,
      timeout,
      report: unreported,
    }).getReader();
    const read = reader.read();
    const cut = assert.rejects(read, isCut);
    await settle();
    tick(999);
    await settle();
    assert.equal(input.cancelled(), false);
    tick(1);
    await cut;
    await settle();
    assert.equal(input.cancelled(), true);
  });

  it('gives every chunk the whole allowance', async (t) => {
    const tick = fakeClock(t);
    const input = source();
    const reader = withIdleTimeout(input.stream, {
      idleMs: 1000,
      timeout,
      report: unreported,
    }).getReader();
    for (let chunk = 0; chunk < 5; chunk += 1) {
      const read = reader.read();
      await settle();
      tick(999);
      input.send(1);
      assert.equal((await read).value?.byteLength, 1);
    }
    const last = reader.read();
    input.end();
    assert.equal((await last).done, true);
  });

  it('reads nothing until it is asked, and costs the sender nothing while the consumer is slow', async (t) => {
    const tick = fakeClock(t);
    const input = source();
    const reader = withIdleTimeout(input.stream, {
      idleMs: 1000,
      timeout,
      report: unreported,
    }).getReader();
    await settle();
    assert.equal(input.pulls(), 0);
    tick(60_000);
    const read = reader.read();
    await settle();
    input.send(2);
    assert.equal((await read).value?.byteLength, 2);
    tick(60_000);
    const last = reader.read();
    input.end();
    assert.equal((await last).done, true);
  });

  it('cuts with the reason of its signal, also one that aborted before', async () => {
    const reason = new Error('gone');
    for (const before of [true, false]) {
      const controller = new AbortController();
      if (before) controller.abort(reason);
      const input = source();
      const read = withIdleTimeout(input.stream, {
        idleMs: 60_000,
        timeout,
        report: unreported,
        signal: controller.signal,
      })
        .getReader()
        .read();
      const cut = assert.rejects(read, (error: unknown) => error === reason);
      await settle();
      controller.abort(reason);
      await cut;
      await settle();
      assert.equal(input.cancelled(), true);
    }
  });

  it('passes a source failure on and cancels the source when it is cancelled', async () => {
    const failure = new Error('reset');
    const failing = withIdleTimeout(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.error(failure);
        },
      }),
      { idleMs: 60_000, timeout, report: unreported },
    );
    await assert.rejects(failing.getReader().read(), (error: unknown) => error === failure);

    const input = source();
    await withIdleTimeout(input.stream, { idleMs: 60_000, timeout, report: unreported }).cancel();
    assert.equal(input.cancelled(), true);
  });

  it('reports a source that cannot be cancelled', async (t) => {
    const tick = fakeClock(t);
    const failure = new Error('stuck');
    const reported: unknown[] = [];
    const stream = new ReadableStream<Uint8Array>(
      {
        cancel() {
          throw failure;
        },
      },
      { highWaterMark: 0 },
    );
    const read = withIdleTimeout(stream, {
      idleMs: 1000,
      timeout,
      report: (error) => reported.push(error),
    })
      .getReader()
      .read();
    const cut = assert.rejects(read, isCut);
    await settle();
    tick(1000);
    await cut;
    await settle();
    assert.deepEqual(reported, [failure]);
  });
});

describe('withMinThroughput', () => {
  /** 100 bytes per second over windows of one second. */
  const options = { minBytesPerSecond: 100, windowMs: 1000, timeout, report: unreported };

  it('cuts a trickle that never goes idle', async (t) => {
    const tick = fakeClock(t);
    const input = source();
    const reader = withMinThroughput(input.stream, options).getReader();
    let received = 0;
    let waited = 0;
    await assert.rejects(async () => {
      // 10 bytes every 200 ms: half of what the rule asks for.
      for (let chunk = 0; chunk < 100; chunk += 1) {
        const read = reader.read();
        await settle();
        tick(200);
        waited += 200;
        input.send(10);
        received += (await read).value?.byteLength ?? 0;
      }
    }, isCut);
    assert.ok(waited <= options.windowMs, 'cut as soon as the first window cannot be met');
    assert.ok(received < options.minBytesPerSecond);
    await settle();
    assert.equal(input.cancelled(), true);
  });

  it('lets a stream that keeps up run for as long as it likes', async (t) => {
    const tick = fakeClock(t);
    const input = source();
    const reader = withMinThroughput(input.stream, options).getReader();
    for (let chunk = 0; chunk < 50; chunk += 1) {
      const read = reader.read();
      await settle();
      tick(200);
      input.send(25);
      assert.equal((await read).value?.byteLength, 25);
    }
    const last = reader.read();
    input.end();
    assert.equal((await last).done, true);
  });

  it('does not let a burst pay for a later stall', async (t) => {
    const tick = fakeClock(t);
    const input = source();
    const reader = withMinThroughput(input.stream, options).getReader();
    const burst = reader.read();
    await settle();
    input.send(1_000_000);
    await burst;
    const stalled = reader.read();
    const cut = assert.rejects(stalled, isCut);
    await settle();
    tick(options.windowMs - 1);
    await settle();
    assert.equal(input.cancelled(), false);
    tick(1);
    await cut;
  });

  it('never cuts a body that ends within the first window, however small', async (t) => {
    const tick = fakeClock(t);
    const input = source();
    const reader = withMinThroughput(input.stream, options).getReader();
    const read = reader.read();
    await settle();
    tick(options.windowMs - 1);
    input.send(1);
    assert.equal((await read).value?.byteLength, 1);
    const last = reader.read();
    input.end();
    assert.equal((await last).done, true);
  });

  it('counts only the time a read waits', async (t) => {
    const tick = fakeClock(t);
    const input = source();
    const reader = withMinThroughput(input.stream, options).getReader();
    for (let chunk = 0; chunk < 10; chunk += 1) {
      const read = reader.read();
      await settle();
      input.send(1);
      assert.equal((await read).value?.byteLength, 1);
      // The consumer takes a minute over each byte.
      tick(60_000);
    }
  });
});
